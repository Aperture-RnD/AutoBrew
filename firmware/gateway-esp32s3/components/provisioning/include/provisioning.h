/*
 * provisioning.h - Wi-Fi bring-up: BLE provisioning (wifi_provisioning, security2 / SRP6a) on
 * first boot, then STA with exponential-backoff + jitter reconnects. No SSID or password is
 * ever compiled in; the SRP6a salt + verifier come from the encrypted gw_cfg NVS image and
 * the matching proof-of-possession lives only in the git-ignored secrets/ output of
 * tools/provision_gateway.py.
 */
#ifndef PROVISIONING_H
#define PROVISIONING_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/** Called on IP up (true) / Wi-Fi lost (false). Runs in the default event loop task. */
typedef void (*prov_net_cb_t)(bool up);

typedef struct {
    const char *service_name; /* BLE name shown in the ESP BLE Provisioning app */
    const uint8_t *salt;
    size_t salt_len;
    const uint8_t *verifier;
    size_t verifier_len;
    prov_net_cb_t on_net;
} prov_config_t;

/**
 * Initializes netif/Wi-Fi, runs BLE provisioning if no network is stored (blocks until done),
 * releases the BLE stack (so ble_central can use it), then connects as a station.
 */
esp_err_t prov_wifi_start(const prov_config_t *cfg);

#ifdef __cplusplus
}
#endif

#endif /* PROVISIONING_H */
