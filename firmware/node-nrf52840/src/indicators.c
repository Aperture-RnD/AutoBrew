/*
 * indicators.c - indicator outputs (monitor-only, ADR-0007: LEDs that tell the brewer
 * something; nothing here can act on the brew).
 *
 * Outputs come from devicetree aliases `ab-ind0`..`ab-ind3` (gpio-leds nodes), so the pin
 * of each indicator is a board overlay choice. Output id i = alias ab-ind<i>; ids are
 * dense (ab-ind1 requires ab-ind0, ...). On our Pro Micro nRF52840 breadboard, ab-ind0 is
 * the red LED (P0.02) and ab-ind1 the blue LED (P1.15); see the board overlay.
 *
 * The control engine (ab_ctrl) is the only caller of indicators_drive(); this module only
 * applies what it is told and reports GPIO errors so they become `output_fault`.
 * Identify (command type 5) temporarily blinks indicator 0; the logical (reported) state
 * is unchanged and is restored when the blink ends.
 */
#include <errno.h>

#include <zephyr/device.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/atomic.h>

#include "app.h"

LOG_MODULE_REGISTER(ab_ind, LOG_LEVEL_INF);

#define IND_SPEC(n) GPIO_DT_SPEC_GET(DT_ALIAS(ab_ind##n), gpios)

/* Build the list of indicator GPIOs from the aliases that exist (dense from 0). */
static const struct gpio_dt_spec ind[] = {
#if DT_NODE_EXISTS(DT_ALIAS(ab_ind0))
	IND_SPEC(0),
#if DT_NODE_EXISTS(DT_ALIAS(ab_ind1))
	IND_SPEC(1),
#if DT_NODE_EXISTS(DT_ALIAS(ab_ind2))
	IND_SPEC(2),
#if DT_NODE_EXISTS(DT_ALIAS(ab_ind3))
	IND_SPEC(3),
#endif
#endif
#endif
#endif
};

BUILD_ASSERT(ARRAY_SIZE(ind) >= 1, "at least one indicator (alias ab-ind0) is required");
BUILD_ASSERT(ARRAY_SIZE(ind) <= AB_MAX_OUTPUTS, "too many indicators");

static atomic_t logical;     /* bit i: logical state of indicator i */
static atomic_t identifying; /* non-zero while the identify blink runs */
static atomic_t blink_ticks; /* remaining half-periods */

static void blink_fn(struct k_timer *t);
K_TIMER_DEFINE(blink_timer, blink_fn, NULL);

/** Half-period of the identify blink (4 Hz blink: 125 ms). */
#define BLINK_HALF_MS 125

/** Identify timer: toggles indicator 0, then restores its logical state. ISR context. */
static void blink_fn(struct k_timer *t)
{
	if (atomic_dec(&blink_ticks) <= 1) {
		k_timer_stop(t);
		atomic_clear(&identifying);
		(void)gpio_pin_set_dt(&ind[0], atomic_test_bit(&logical, 0) ? 1 : 0);
		return;
	}
	(void)gpio_pin_toggle_dt(&ind[0]);
}

int indicators_init(struct ab_caps *caps)
{
	caps->n_outputs = 0u;
	for (size_t i = 0; i < ARRAY_SIZE(ind); i++) {
		int err;

		if (!gpio_is_ready_dt(&ind[i])) {
			LOG_ERR("indicator %u GPIO not ready", (unsigned int)i);
			return -ENODEV;
		}
		err = gpio_pin_configure_dt(&ind[i], GPIO_OUTPUT_INACTIVE);
		if (err != 0) {
			LOG_ERR("indicator %u configure failed (%d)", (unsigned int)i, err);
			return err;
		}
		caps->outputs[i] = (struct ab_output_cap){ (uint8_t)i, AB_OUT_LED };
		caps->n_outputs++;
	}
	return 0;
}

int indicators_drive(uint8_t id, uint8_t state, void *user)
{
	ARG_UNUSED(user);
	if (id >= ARRAY_SIZE(ind) || state > AB_OUTPUT_ON) {
		return -EINVAL;
	}
	if (state == AB_OUTPUT_ON) {
		atomic_set_bit(&logical, id);
	} else {
		atomic_clear_bit(&logical, id);
	}
	/* While identify blinks indicator 0, the timer owns the pin; it restores on exit. */
	if (id == 0u && atomic_get(&identifying) != 0) {
		return 0;
	}
	return gpio_pin_set_dt(&ind[id], state == AB_OUTPUT_ON ? 1 : 0);
}

void indicators_identify(uint8_t seconds)
{
	if (seconds == 0u || seconds > 60u) {
		return;
	}
	atomic_set(&blink_ticks, (atomic_val_t)seconds * (1000 / BLINK_HALF_MS));
	atomic_set(&identifying, 1);
	k_timer_start(&blink_timer, K_MSEC(BLINK_HALF_MS), K_MSEC(BLINK_HALF_MS));
}
