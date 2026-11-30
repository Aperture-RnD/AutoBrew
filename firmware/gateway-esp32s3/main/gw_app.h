/*
 * gw_app.h - the gateway core task: the only owner of the router, offline store and backfill
 * state. Every other task (NimBLE host, MQTT, esp_timer, event loop) only enqueues events.
 */
#ifndef GW_APP_H
#define GW_APP_H

#include "esp_err.h"
#include "gw_config.h"

/** Starts the core task, MQTT link, timekeeping and BLE central. Wi-Fi must be initialized. */
esp_err_t gw_app_start(const gw_config_t *cfg);

/** Network state hook for provisioning (IP up/down). Safe from any task. */
void gw_app_net_changed(bool up);

/** Must run before Wi-Fi: opens the offline store and timekeeping (needs NVS). */
esp_err_t gw_app_init_storage(void);

#endif /* GW_APP_H */
