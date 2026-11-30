/*
 * main.c - AutoBrew nRF52840 sensor node: boot sequence and the single event loop.
 *
 * Concurrency model (simple on purpose):
 *   - The MAIN THREAD is the only writer of the control engine (ab_ctrl) and command
 *     processor (ab_cmd_proc): it samples sensors, evaluates alert rules, processes
 *     commands, supervises the link and feeds the watchdog.
 *   - The Bluetooth RX thread only (a) reads Caps/State through app_encode_*() under
 *     `node_lock` and (b) queues command frames into the bounded `cmd_q`.
 *   - Indicator GPIOs are written only from the main thread (via ab_ctrl's drive hook)
 *     and by the identify blink timer.
 *
 * The watchdog is fed only from the main loop, so a stuck loop (sensor driver hang,
 * deadlock) resets the node; the next boot reports `watchdog_reset`.
 */
#include <errno.h>
#include <string.h>

#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/device.h>
#include <zephyr/drivers/hwinfo.h>
#include <zephyr/drivers/watchdog.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/settings/settings.h>
#include <zephyr/sys/reboot.h>
#include <zephyr/sys/util.h>

#include <app_version.h>
#include <nrfx.h> /* NRF_FICR (MDK register definitions) */

#include "app.h"

LOG_MODULE_REGISTER(ab_main, LOG_LEVEL_INF);

/* ---- node state (guarded by node_lock) ------------------------------------------ */

static K_MUTEX_DEFINE(node_lock);
static uint64_t node_uid;
static struct ab_caps caps;
static struct ab_ctrl ctrl;
static struct ab_cmd_proc proc;
static const uint8_t fw_version[3] = { APP_VERSION_MAJOR, APP_VERSION_MINOR, APP_PATCHLEVEL };

/* ---- command queue (BT RX thread -> main thread) -------------------------------- */

struct cmd_msg {
	uint16_t len;
	uint8_t data[AB_CMD_MAX_LEN];
};

/* Bounded: a flood of writes can never exhaust memory; excess writes get an ATT error. */
K_MSGQ_DEFINE(cmd_q, sizeof(struct cmd_msg), 4, 4);

static atomic_t link_up;

uint64_t app_uid(void)
{
	return node_uid;
}

size_t app_encode_caps(uint8_t *buf, size_t cap)
{
	size_t n;

	(void)k_mutex_lock(&node_lock, K_FOREVER);
	n = ab_caps_encode(&caps, buf, cap);
	(void)k_mutex_unlock(&node_lock);
	return n;
}

size_t app_encode_state(uint8_t *buf, size_t cap)
{
	struct ab_state s;
	size_t n;

	(void)k_mutex_lock(&node_lock, K_FOREVER);
	ab_ctrl_fill_state(&ctrl, node_uid, proc.last_seq, fw_version, &s);
	(void)k_mutex_unlock(&node_lock);
	n = ab_state_encode(&s, buf, cap);
	return n;
}

int app_submit_cmd(const uint8_t *buf, uint16_t len)
{
	struct cmd_msg m;

	if (len > sizeof(m.data)) {
		return -EMSGSIZE;
	}
	m.len = len;
	memcpy(m.data, buf, len);
	return k_msgq_put(&cmd_q, &m, K_NO_WAIT) == 0 ? 0 : -ENOMEM;
}

void app_link_changed(bool authenticated_up)
{
	/* Read by the main loop within <= 1 s (link supervision, State on (re)connect). */
	atomic_set(&link_up, authenticated_up ? 1 : 0);
}

/* ---- helpers --------------------------------------------------------------------- */

/** Reads the 64-bit FICR device ID used as node UID (protocol: DEVICEID[1]:DEVICEID[0]). */
static uint64_t read_uid(void)
{
	return ((uint64_t)NRF_FICR->DEVICEID[1] << 32) | (uint64_t)NRF_FICR->DEVICEID[0];
}

/** Default configuration from Kconfig: the out-of-the-box alert rules. */
static void default_cfg(struct ab_ctrl_cfg *d)
{
	memset(d, 0, sizeof(*d));
	d->report_interval_s = CONFIG_AUTOBREW_DEFAULT_REPORT_INTERVAL_S;
	/* Indicator 0 (on-board LED): brew temperature outside the style band. */
	d->rules[0] = (struct ab_rule){ 0u, 0u, AB_TRIGGER_OUTSIDE, 1u, CONFIG_AUTOBREW_DEFAULT_BREW_LOW_E4,
					CONFIG_AUTOBREW_DEFAULT_BREW_HIGH_E4, CONFIG_AUTOBREW_DEFAULT_BREW_HYST_E4 };
	d->rule_mask = 0x01u;
	/* Indicator 1 (external LED, if fitted): ambient temperature too warm. */
	if (caps.n_outputs > 1u) {
		d->rules[1] = (struct ab_rule){ 1u, 1u, AB_TRIGGER_ABOVE, 1u, 0, CONFIG_AUTOBREW_DEFAULT_AMBIENT_HIGH_E4,
						CONFIG_AUTOBREW_DEFAULT_BREW_HYST_E4 };
		d->rule_mask |= 0x02u;
	}
}

/* ---- watchdog -------------------------------------------------------------------- */

#if DT_NODE_HAS_STATUS(DT_ALIAS(watchdog0), okay)
static const struct device *const wdt = DEVICE_DT_GET(DT_ALIAS(watchdog0));
#else
#error "AutoBrew requires a watchdog (alias watchdog0)"
#endif
static int wdt_channel = -1;

/** Starts the hardware watchdog. Once started it cannot be stopped (nRF52 WDT). */
static int watchdog_start(void)
{
	struct wdt_timeout_cfg cfg = {
		.window = { .min = 0u, .max = CONFIG_AUTOBREW_WDT_TIMEOUT_MS },
		.callback = NULL,
		.flags = WDT_FLAG_RESET_SOC,
	};
	int err;

	if (!device_is_ready(wdt)) {
		return -ENODEV;
	}
	wdt_channel = wdt_install_timeout(wdt, &cfg);
	if (wdt_channel < 0) {
		return wdt_channel;
	}
	err = wdt_setup(wdt, WDT_OPT_PAUSE_HALTED_BY_DBG);
	if (err != 0) {
		return err;
	}
	return wdt_feed(wdt, wdt_channel);
}

static void watchdog_feed(void)
{
	if (wdt_channel >= 0) {
		(void)wdt_feed(wdt, wdt_channel);
	}
}

/* ---- notifications --------------------------------------------------------------- */

static void send_state(void)
{
	uint8_t buf[AB_STATE_MAX_LEN];
	size_t n = app_encode_state(buf, sizeof(buf));
	int err;

	if (n == 0u) {
		LOG_ERR("state encode failed");
		return;
	}
	err = ble_notify_state(buf, n);
	if (err != 0 && err != -ENOTCONN && err != -EAGAIN) {
		LOG_WRN("state notify failed (%d)", err);
	}
}

static uint32_t tlm_seq;

/** Sends the latest sample as a Telemetry notification. */
static void send_telemetry(int64_t sample_ms, int64_t now_ms)
{
	struct ab_telemetry t;
	uint8_t buf[AB_TELEMETRY_MAX_LEN];
	int64_t age = now_ms - sample_ms;
	size_t n = 0u;
	bool ok;
	int err;

	(void)k_mutex_lock(&node_lock, K_FOREVER);
	ok = ab_ctrl_fill_telemetry(&ctrl, node_uid, tlm_seq, (uint16_t)CLAMP(age, 0, UINT16_MAX), &t);
	(void)k_mutex_unlock(&node_lock);
	if (!ok) {
		return;
	}
	n = ab_telemetry_encode(&t, buf, sizeof(buf));
	if (n == 0u) {
		LOG_ERR("telemetry encode failed");
		return;
	}
	tlm_seq++; /* wraps; gap/duplicate detection only */
	err = ble_notify_telemetry(buf, n);
	if (err != 0 && err != -ENOTCONN && err != -EAGAIN) {
		LOG_WRN("telemetry notify failed (%d)", err);
	}
}

/* ---- command handling ------------------------------------------------------------ */

/**
 * Processes one queued command frame end to end (protocol README section 5; the steps are
 * implemented and documented in ab_cmd_proc.c): decode -> target -> replay -> capability
 * -> mode -> persist -> apply -> ack. Then sends the Ack notification (always carrying the
 * resulting reported state) and, if control state changed, a fresh State notification.
 */
static void handle_command(const struct cmd_msg *m, int64_t *next_tlm_ms)
{
	struct ab_ack ack;
	struct ab_cmd_effects fx;
	uint8_t buf[AB_ACK_MAX_LEN];
	size_t n;
	int err;

	(void)k_mutex_lock(&node_lock, K_FOREVER);
	ab_cmd_process(&proc, m->data, m->len, &ack, &fx);
	(void)k_mutex_unlock(&node_lock);

	if (!fx.send_ack) {
		LOG_WRN("dropped unaddressable command frame (len %u)", m->len);
		return;
	}
	/* Log type/seq/result only: never payload bytes. */
	LOG_INF("cmd type=%u seq=%u -> %s%s%s", fx.type, fx.seq, ack.result == AB_RESULT_APPLIED ? "applied" : "rejected",
		ack.result == AB_RESULT_APPLIED ? "" : " ",
		ack.result == AB_RESULT_APPLIED ? "" : ab_reason_name(ack.reason));

	n = ab_ack_encode(&ack, buf, sizeof(buf));
	if (n == 0u) {
		LOG_ERR("ack encode failed");
	} else {
		err = ble_notify_ack(buf, n);
		if (err != 0) {
			LOG_WRN("ack notify failed (%d)", err);
		}
	}
	if (fx.identify_s > 0u) {
		indicators_identify(fx.identify_s);
	}
	if (fx.interval_changed) {
		*next_tlm_ms = k_uptime_get() + (int64_t)ctrl.cfg.report_interval_s * 1000;
	}
	if (fx.state_changed) {
		send_state();
	}
}

/* ---- boot ------------------------------------------------------------------------ */

/** Boot-time setup. Any failure here is fatal: we never run half-initialised. */
static int boot(void)
{
	struct ab_persist_rec rec;
	struct ab_ctrl_cfg defaults;
	uint32_t passkey = 0u;
	uint32_t cause = 0u;
	bool corrupt = false;
	bool have_rec;
	int err;

	node_uid = read_uid();
	caps.node_uid = node_uid;
	LOG_INF("AutoBrew node fw %u.%u.%u id n-%08x%08x", fw_version[0], fw_version[1], fw_version[2],
		(unsigned int)(node_uid >> 32), (unsigned int)(node_uid & 0xffffffffu));

	err = indicators_init(&caps);
	if (err != 0) {
		return err;
	}
	err = sensors_init(&caps, node_uid);
	if (err != 0) {
		return err;
	}
	err = storage_init();
	if (err != 0) {
		return err;
	}
	err = bt_enable(NULL);
	if (err != 0) {
		LOG_ERR("bt_enable failed (%d)", err);
		return err;
	}
	err = settings_load(); /* our record, the passkey and the BLE bonds */
	if (err != 0) {
		LOG_ERR("settings_load failed (%d)", err);
		return err;
	}
	err = storage_get_or_create_passkey(&passkey);
	if (err != 0) {
		return err;
	}

	default_cfg(&defaults);
	have_rec = storage_get_rec(&rec, &corrupt);
	(void)k_mutex_lock(&node_lock, K_FOREVER);
	if (!ab_ctrl_init(&ctrl, &caps, have_rec ? &rec.cfg : NULL, &defaults,
			  (uint32_t)CONFIG_AUTOBREW_LINK_LOSS_TIMEOUT_S * 1000u, k_uptime_get(), indicators_drive,
			  NULL)) {
		(void)k_mutex_unlock(&node_lock);
		LOG_ERR("capabilities unusable");
		return -EINVAL;
	}
	if (corrupt) {
		ab_ctrl_latch_fault(&ctrl, AB_FAULT_BIT_CONFIG_INVALID);
	}
	if (hwinfo_get_reset_cause(&cause) == 0) {
		if ((cause & RESET_WATCHDOG) != 0u) {
			ab_ctrl_latch_fault(&ctrl, AB_FAULT_BIT_WATCHDOG_RESET);
			LOG_WRN("previous reset was caused by the watchdog");
		}
		(void)hwinfo_clear_reset_cause();
	}
	ab_cmd_proc_init(&proc, node_uid, have_rec ? rec.last_seq : 0u, have_rec ? rec.last_cmd_id : NULL, &ctrl,
			 storage_save_rec, NULL);
	(void)k_mutex_unlock(&node_lock);

	err = ble_start(passkey);
	passkey = 0u;
	if (err != 0) {
		return err;
	}
	err = watchdog_start();
	if (err != 0) {
		LOG_ERR("watchdog start failed (%d)", err);
		return err;
	}
	return 0;
}

int main(void)
{
	const int64_t sample_period_ms = (int64_t)CONFIG_AUTOBREW_SAMPLE_PERIOD_S * 1000;
	int64_t next_sample_ms;
	int64_t next_tlm_ms;
	int64_t last_sample_ms = 0;
	bool was_up = false;
	int err = boot();

	if (err != 0) {
		/* Fail safe: reboot rather than run without security, storage or watchdog. */
		LOG_ERR("boot failed (%d): rebooting in 5 s", err);
		k_sleep(K_SECONDS(5));
		sys_reboot(SYS_REBOOT_COLD);
	}

	next_sample_ms = k_uptime_get();
	next_tlm_ms = next_sample_ms + 1000; /* first telemetry right after the first sample */

	for (;;) {
		struct cmd_msg m;
		int64_t now = k_uptime_get();
		int64_t wait_ms = MIN(next_sample_ms, next_tlm_ms) - now;
		bool up;

		watchdog_feed();

		/* Sleep until the next deadline, a command, or a link change (max 1 s). */
		wait_ms = CLAMP(wait_ms, 0, 1000);
		if (k_msgq_get(&cmd_q, &m, K_MSEC(wait_ms)) == 0) {
			/*
			 * One command per pass, then fall through to the deadline checks: a command
			 * flood (even from the authenticated gateway) can never starve sampling and
			 * alert-rule evaluation.
			 */
			handle_command(&m, &next_tlm_ms);
		}
		now = k_uptime_get();

		/* Link supervision: MANUAL reverts to AUTO after the link-loss timeout. */
		up = atomic_get(&link_up) != 0;
		(void)k_mutex_lock(&node_lock, K_FOREVER);
		bool reverted = ab_ctrl_link_tick(&ctrl, up, now);
		(void)k_mutex_unlock(&node_lock);
		if (reverted) {
			LOG_WRN("gateway link lost for %d s in manual: reverted to auto",
				CONFIG_AUTOBREW_LINK_LOSS_TIMEOUT_S);
		}
		if (up && !was_up) {
			send_state(); /* fresh state for a (re)connected gateway */
		}
		was_up = up;

		/* Sampling + automatic control (alert rules) on every sample. */
		if (now >= next_sample_ms) {
			struct ab_channel chs[AB_MAX_CHANNELS];
			uint16_t sf = sensors_sample(&caps, chs);
			bool changed;

			last_sample_ms = k_uptime_get();
			(void)k_mutex_lock(&node_lock, K_FOREVER);
			changed = ab_ctrl_on_sample(&ctrl, chs, caps.n_channels, sf);
			(void)k_mutex_unlock(&node_lock);
			if (changed || reverted) {
				send_state();
			}
			next_sample_ms += sample_period_ms;
			if (next_sample_ms <= last_sample_ms) {
				next_sample_ms = last_sample_ms + sample_period_ms; /* never burst-catch-up */
			}
		} else if (reverted) {
			send_state();
		}

		if (now >= next_tlm_ms && last_sample_ms != 0) {
			send_telemetry(last_sample_ms, k_uptime_get());
			next_tlm_ms = now + (int64_t)ctrl.cfg.report_interval_s * 1000;
		}
	}
	return 0;
}
