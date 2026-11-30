/*
 * sensors.c - sensor HAL of the AutoBrew node (ADR-0004: generic typed channels).
 *
 * Fixed channel layout, identical for both drivers so the cloud sees the same
 * capabilities whichever is built:
 *   ch 0  temperature (degC)  brew probe       DS18B20 on 1-Wire   (maxim,ds18b20)
 *   ch 1  temperature (degC)  ambient          SHT30 on I2C 0x44   (sensirion,sht3xd)
 *   ch 2  humidity    (%RH)   ambient          SHT30
 *
 * Driver selection (Kconfig choice):
 *   CONFIG_AUTOBREW_SENSORS_HW   real sensors through the Zephyr sensor API
 *   CONFIG_AUTOBREW_SENSORS_SIM  deterministic simulator (ab_sim), no hardware needed
 *
 * Fail-loud: a sensor that is absent, failed init, fails to read, or returns an
 * implausible value is reported as status FAULT (value 0) with the matching fault bit; the
 * alert rule on that channel then turns its indicator ON (ab_rule_eval).
 */
#include <errno.h>

#include <zephyr/device.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>

#include "app.h"

#if defined(CONFIG_AUTOBREW_SENSORS_HW)
#include <zephyr/drivers/sensor.h>
#endif

LOG_MODULE_REGISTER(ab_sensors, LOG_LEVEL_INF);

#define CH_BREW_TEMP    0u
#define CH_AMBIENT_TEMP 1u
#define CH_AMBIENT_RH   2u
#define N_CHANNELS      3u

static const struct ab_channel_cap layout[N_CHANNELS] = {
	{ CH_BREW_TEMP, AB_KIND_TEMPERATURE, AB_UNIT_DEGC },
	{ CH_AMBIENT_TEMP, AB_KIND_TEMPERATURE, AB_UNIT_DEGC },
	{ CH_AMBIENT_RH, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH },
};

/** Fault bit helper. */
#define FBIT(b) ((uint16_t)(1u << (b)))

#if defined(CONFIG_AUTOBREW_SENSORS_SIM)

static struct ab_sim sim;
static K_MUTEX_DEFINE(sim_lock);

int sensors_init(struct ab_caps *caps, uint64_t seed)
{
	ab_sim_init(&sim, seed);
	caps->n_channels = N_CHANNELS;
	memcpy(caps->channels, layout, sizeof(layout));
	LOG_WRN("SIMULATED sensors (CONFIG_AUTOBREW_SENSORS_SIM)");
	return 0;
}

uint16_t sensors_sample(const struct ab_caps *caps, struct ab_channel *out)
{
	uint16_t faults = 0u;

	(void)k_mutex_lock(&sim_lock, K_FOREVER);
	(void)ab_sim_sample(&sim, caps, out);
	(void)k_mutex_unlock(&sim_lock);
	for (uint8_t i = 0u; i < caps->n_channels; i++) {
		if (out[i].status != AB_CH_OK) {
			faults |= FBIT(AB_FAULT_BIT_SENSOR_FAULT);
		}
	}
	return faults;
}

int sensors_sim_set_fault(uint8_t ch, bool fault)
{
	if (ch >= N_CHANNELS) {
		return -EINVAL;
	}
	(void)k_mutex_lock(&sim_lock, K_FOREVER);
	if (fault) {
		sim.fault_mask = (uint8_t)(sim.fault_mask | (1u << ch));
	} else {
		sim.fault_mask = (uint8_t)(sim.fault_mask & (uint8_t)~(1u << ch));
	}
	(void)k_mutex_unlock(&sim_lock);
	return 0;
}

#else /* CONFIG_AUTOBREW_SENSORS_HW */

#if DT_HAS_COMPAT_STATUS_OKAY(maxim_ds18b20)
static const struct device *const ds18b20 = DEVICE_DT_GET_ONE(maxim_ds18b20);
#else
static const struct device *const ds18b20; /* not in devicetree: channel 0 always faults */
#endif

#if DT_HAS_COMPAT_STATUS_OKAY(sensirion_sht3xd)
static const struct device *const sht3x = DEVICE_DT_GET_ONE(sensirion_sht3xd);
#else
static const struct device *const sht3x;
#endif

/** DS18B20 power-on-reset register value (85.0000 degC): a conversion did not happen. */
#define DS18B20_POR_E4 850000

/** Fetch attempts per sample (1-Wire bit timing can be disturbed by radio activity). */
#define FETCH_ATTEMPTS 2

#if CONFIG_AUTOBREW_VCC_SWITCH_LEVEL >= 0
/**
 * nice!nano-style Pro Micro boards gate the VCC pin (which powers the external sensors)
 * with a MOSFET on P0.13. Drive it to the configured "on" level before the first sample,
 * then give the sensors time to power up. Without this the probe never answers.
 */
static int sensor_power_on(void)
{
	const struct device *const gpio0 = DEVICE_DT_GET(DT_NODELABEL(gpio0));

	if (!device_is_ready(gpio0)) {
		return -ENODEV;
	}
	int err = gpio_pin_configure(gpio0, 13, CONFIG_AUTOBREW_VCC_SWITCH_LEVEL != 0
							? GPIO_OUTPUT_HIGH
							: GPIO_OUTPUT_LOW);
	if (err == 0) {
		k_msleep(50); /* sensor power-up */
	}
	return err;
}
#endif

int sensors_init(struct ab_caps *caps, uint64_t seed)
{
	ARG_UNUSED(seed);
#if CONFIG_AUTOBREW_VCC_SWITCH_LEVEL >= 0
	if (sensor_power_on() != 0) {
		LOG_ERR("sensor power switch (P0.13) failed: external sensors unpowered");
	}
#endif
	caps->n_channels = N_CHANNELS;
	memcpy(caps->channels, layout, sizeof(layout));
	/* Not fatal: a missing sensor is reported as a faulted channel (fail-loud). */
	if (ds18b20 == NULL || !device_is_ready(ds18b20)) {
		LOG_WRN("DS18B20 brew probe not ready: channel 0 will report fault");
	}
	if (sht3x == NULL || !device_is_ready(sht3x)) {
		LOG_WRN("SHT30 not ready: channels 1-2 will report fault");
	}
	return 0;
}

/** sample_fetch with a bounded retry. Returns 0 or the last error. */
static int fetch(const struct device *dev)
{
	int err = -ENODEV;

	if (dev == NULL || !device_is_ready(dev)) {
		return -ENODEV;
	}
	for (int i = 0; i < FETCH_ATTEMPTS; i++) {
		err = sensor_sample_fetch(dev);
		if (err == 0) {
			return 0;
		}
	}
	return err;
}

/**
 * Reads one Zephyr sensor channel into an AutoBrew channel record. Converts to
 * ten-thousandths and range-checks against the kind's plausible range; anything else is a
 * fault. Returns the fault bits to raise.
 */
static uint16_t read_channel(const struct device *dev, enum sensor_channel sc, const struct ab_channel_cap *cap,
			     struct ab_channel *out)
{
	struct sensor_value sv;
	int32_t v = 0;

	*out = (struct ab_channel){ cap->ch, cap->kind, cap->unit, AB_CH_FAULT, 0 };
	if (sensor_channel_get(dev, sc, &sv) != 0) {
		return FBIT(AB_FAULT_BIT_SENSOR_FAULT);
	}
	if (!ab_sensor_value_to_e4(sv.val1, sv.val2, &v) || !ab_value_in_kind_range(cap->kind, v)) {
		return (uint16_t)(FBIT(AB_FAULT_BIT_SENSOR_FAULT) | FBIT(AB_FAULT_BIT_SENSOR_OUT_OF_RANGE));
	}
	out->status = AB_CH_OK;
	out->value_e4 = v;
	return 0u;
}

uint16_t sensors_sample(const struct ab_caps *caps, struct ab_channel *out)
{
	uint16_t faults = 0u;
	int err;

	ARG_UNUSED(caps);

	/* ch 0: DS18B20 brew probe. The driver blocks for the conversion (750 ms at 12 bit). */
	err = fetch(ds18b20);
	if (err == 0) {
		faults |= read_channel(ds18b20, SENSOR_CHAN_AMBIENT_TEMP, &layout[0], &out[0]);
		if (out[0].status == AB_CH_OK && out[0].value_e4 == DS18B20_POR_E4) {
			/* 85.0 degC is the POR scratchpad value: treat as a failed conversion. */
			out[0] = (struct ab_channel){ CH_BREW_TEMP, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_FAULT, 0 };
			faults |= FBIT(AB_FAULT_BIT_SENSOR_FAULT);
		}
	} else {
#if defined(CONFIG_AUTOBREW_BREW_FALLBACK_DIE_TEMP) && DT_HAS_COMPAT_STATUS_OKAY(nordic_nrf_temp)
		/*
		 * Demo fallback (off by default): with no DS18B20 answering, report the nRF52840's
		 * on-chip temperature sensor on the brew channel so the node still reads a real sensor
		 * and drives its alert rule. Logged once so it is never mistaken for the probe.
		 */
		static const struct device *const die = DEVICE_DT_GET_ONE(nordic_nrf_temp);
		static bool announced;

		if (!announced) {
			LOG_WRN("no DS18B20: brew channel uses the on-chip temperature sensor (demo fallback)");
			announced = true;
		}
		if (fetch(die) == 0) {
			faults |= read_channel(die, SENSOR_CHAN_DIE_TEMP, &layout[0], &out[0]);
		} else {
			out[0] = (struct ab_channel){ CH_BREW_TEMP, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_FAULT, 0 };
			faults |= FBIT(AB_FAULT_BIT_SENSOR_FAULT);
		}
#else
		out[0] = (struct ab_channel){ CH_BREW_TEMP, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_FAULT, 0 };
		faults |= FBIT(AB_FAULT_BIT_SENSOR_FAULT);
#endif
	}

	/* ch 1 + 2: SHT30 ambient temperature + humidity from one measurement. */
	err = fetch(sht3x);
	if (err == 0) {
		faults |= read_channel(sht3x, SENSOR_CHAN_AMBIENT_TEMP, &layout[1], &out[1]);
		faults |= read_channel(sht3x, SENSOR_CHAN_HUMIDITY, &layout[2], &out[2]);
	} else {
		out[1] = (struct ab_channel){ CH_AMBIENT_TEMP, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_FAULT, 0 };
		out[2] = (struct ab_channel){ CH_AMBIENT_RH, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH, AB_CH_FAULT, 0 };
		faults |= FBIT(AB_FAULT_BIT_SENSOR_FAULT);
	}
	return faults;
}

int sensors_sim_set_fault(uint8_t ch, bool fault)
{
	ARG_UNUSED(ch);
	ARG_UNUSED(fault);
	return -ENOTSUP;
}

#endif /* CONFIG_AUTOBREW_SENSORS_SIM */
