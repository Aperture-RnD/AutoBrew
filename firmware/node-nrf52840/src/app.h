/*
 * app.h - interfaces between the AutoBrew node modules (Zephyr glue).
 *
 *   main.c       event loop: owns the control engine + command processor (one thread)
 *   ble.c        GATT peripheral, LESC pairing window, accept list
 *   sensors.c    sensor HAL: simulated driver or DS18B20 + SHT30 via the Zephyr sensor API
 *   indicators.c indicator outputs (LEDs from devicetree aliases ab-ind0..3), identify blink
 *   storage.c    settings/NVS: persisted command counters + config, device passkey
 *   shell_cmds.c USB-console provisioning commands (physical access only)
 */
#ifndef AB_APP_H
#define AB_APP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "ab_util.h"

/* ---- main.c ---------------------------------------------------------------------- */

/** This node's 64-bit hardware UID (FICR DEVICEID[1]:DEVICEID[0]). */
uint64_t app_uid(void);

/** Encodes the Capabilities frame. Returns its length, or 0 on error. Thread-safe. */
size_t app_encode_caps(uint8_t *buf, size_t cap);

/** Encodes a fresh State frame. Returns its length, or 0 on error. Thread-safe. */
size_t app_encode_state(uint8_t *buf, size_t cap);

/**
 * Queues a frame written to the Command characteristic for the main thread (bounded queue,
 * never blocks). Returns 0, -EMSGSIZE for an oversize frame, or -ENOMEM if the queue is full.
 */
int app_submit_cmd(const uint8_t *buf, uint16_t len);

/** Called by ble.c whenever the authenticated gateway link goes up or down. */
void app_link_changed(bool authenticated_up);

/* ---- ble.c ----------------------------------------------------------------------- */

/**
 * Starts the AutoBrew peripheral. Call after bt_enable() and settings_load().
 * `passkey` is the device's static label passkey (0..999999); it is never logged.
 */
int ble_start(uint32_t passkey);

/** Sends a frame as a notification on the given characteristic if subscribed. */
int ble_notify_telemetry(const uint8_t *buf, size_t len);
int ble_notify_state(const uint8_t *buf, size_t len);
int ble_notify_ack(const uint8_t *buf, size_t len);

/** True if a gateway bond exists. */
bool ble_is_bonded(void);

/** True while the pairing window is open. */
bool ble_pairing_window_open(void);

/** Deletes all bonds (local bond reset for re-pairing, ADR-0006). Reboot afterwards. */
int ble_unpair_all(void);

/* ---- sensors.c ------------------------------------------------------------------- */

/** Initialises the sensor HAL and fills the channel part of `caps`. */
int sensors_init(struct ab_caps *caps, uint64_t seed);

/**
 * Samples every channel into `out` (caps order). A channel whose sensor is missing,
 * failed or out of range is reported as AB_CH_FAULT with value 0. Returns the sensor fault
 * bits (AB_FAULT_BIT_SENSOR_FAULT / SENSOR_OUT_OF_RANGE).
 */
uint16_t sensors_sample(const struct ab_caps *caps, struct ab_channel *out);

/** Simulator only: forces channel `ch` to fault (true) or back to normal. */
int sensors_sim_set_fault(uint8_t ch, bool fault);

/* ---- indicators.c ---------------------------------------------------------------- */

/** Initialises the indicator GPIOs (all off) and fills the output part of `caps`. */
int indicators_init(struct ab_caps *caps);

/** ab_drive_fn hook: sets indicator `id` on/off. 0 or negative errno. */
int indicators_drive(uint8_t id, uint8_t state, void *user);

/** Blinks indicator 0 for `seconds`, then restores its logical state. */
void indicators_identify(uint8_t seconds);

/* ---- storage.c ------------------------------------------------------------------- */

/** Initialises the settings backend. Call before bt_enable()/settings_load(). */
int storage_init(void);

/** After settings_load(): the persisted record if one was found and decoded. */
bool storage_get_rec(struct ab_persist_rec *rec, bool *corrupt);

/** ab_persist_fn hook: durably stores the record. 0 or negative errno. */
int storage_save_rec(const struct ab_persist_rec *rec, void *user);

/**
 * After settings_load(): returns the device passkey, generating it with the CSPRNG and
 * persisting it on first boot.
 */
int storage_get_or_create_passkey(uint32_t *passkey);

#endif /* AB_APP_H */
