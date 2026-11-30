/*
 * uf2_touch.c - "1200-baud touch" into the UF2 bootloader.
 *
 * The Pro Micro nRF52840 ships with the Adafruit nRF52 UF2 bootloader. Its factory firmware
 * (like the Adafruit Arduino core) reboots into the bootloader when the host opens the USB
 * serial port at 1200 baud and closes it again. Without this, once our firmware replaces the
 * factory app, the only way back to the bootloader is the RST pin, which is unreliable on a
 * breadboarded board with press-fit headers.
 *
 * Mechanism: a low-priority thread polls the CDC ACM port's line coding. When the host has
 * set 1200 baud and dropped DTR (port closed), we write the bootloader's "enter UF2 mass
 * storage" magic to GPREGRET (retained across a soft reset) and reboot.
 *
 * Security: this needs physical USB access, which already lets anyone enter the bootloader
 * with a double reset; it adds no remote path (accepted course-release risk, threat model TB1).
 * Disable with CONFIG_AUTOBREW_UF2_TOUCH_RESET=n for a locked-down build.
 */
#include <zephyr/device.h>
#include <zephyr/drivers/uart.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/reboot.h>

#include <hal/nrf_power.h>

LOG_MODULE_REGISTER(uf2_touch, LOG_LEVEL_INF);

/** Adafruit nRF52 bootloader: GPREGRET value that selects UF2 (USB drive) mode. */
#define UF2_BOOTLOADER_MAGIC 0x57u
/** The conventional "touch" baud rate used by Arduino-style tools. */
#define TOUCH_BAUD 1200u
/** Poll period: fast enough for host tools, negligible CPU. */
#define POLL_MS 100

static const struct device *const cdc = DEVICE_DT_GET_ONE(zephyr_cdc_acm_uart);

/** Polls the CDC ACM line coding and reboots into the bootloader on a 1200-baud touch. */
static void uf2_touch_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a);
	ARG_UNUSED(b);
	ARG_UNUSED(c);

	if (!device_is_ready(cdc)) {
		LOG_WRN("USB serial not ready; 1200-baud touch disabled");
		return;
	}
	for (;;) {
		uint32_t baud = 0u;
		uint32_t dtr = 1u;

		/* Both reads must succeed; on any error just keep polling. */
		if (uart_line_ctrl_get(cdc, UART_LINE_CTRL_BAUD_RATE, &baud) == 0 &&
		    uart_line_ctrl_get(cdc, UART_LINE_CTRL_DTR, &dtr) == 0 &&
		    baud == TOUCH_BAUD && dtr == 0u) {
			LOG_INF("1200-baud touch: rebooting into the UF2 bootloader");
			k_msleep(50); /* let the log line drain */
			nrf_power_gpregret_set(NRF_POWER, 0u, UF2_BOOTLOADER_MAGIC);
			sys_reboot(SYS_REBOOT_WARM);
		}
		k_msleep(POLL_MS);
	}
}

K_THREAD_DEFINE(uf2_touch_tid, 768, uf2_touch_thread, NULL, NULL, NULL,
		K_LOWEST_APPLICATION_THREAD_PRIO, 0, 1000);
