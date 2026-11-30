/*
 * app_main.c - AutoBrew gateway boot sequence.
 *
 *   1. encrypted NVS (keys from nvs_keys)      - fail closed if not provisioned
 *   2. provisioning image (gw_cfg)             - gatewayId, endpoint, mTLS creds, SRP verifier
 *   3. boot ID + offline store recovery
 *   4. Wi-Fi: BLE provisioning (security2) on first boot, then STA with backoff
 *   5. MQTT link, SNTP, core task, BLE central
 * A gateway that is not provisioned does nothing on the network; it only logs how to fix it.
 */
#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "gw_app.h"
#include "gw_config.h"
#include "provisioning.h"

static const char *TAG = "main";

static gw_config_t s_cfg;

/** Parks the device safely (no radio, no network) when it cannot run securely. */
static void halt(const char *why)
{
    for (;;) {
        ESP_LOGE(TAG, "gateway halted: %s (see firmware/gateway-esp32s3/README.md)", why);
        vTaskDelay(pdMS_TO_TICKS(30000));
    }
}

void app_main(void)
{
    if (gw_nvs_init_secure() != ESP_OK) {
        halt("encrypted NVS unavailable / not provisioned");
    }
    if (gw_config_load(&s_cfg) != ESP_OK) {
        halt("provisioning image missing or invalid");
    }
    if (gw_app_init_storage() != ESP_OK) {
        halt("offline store / boot ID init failed");
    }

    /* BLE service name for provisioning: PROV_ + last 6 chars of the gateway ID (not secret). */
    char service[16];
    const size_t idlen = strlen(s_cfg.gateway_id);
    snprintf(service, sizeof service, "PROV_%.6s", s_cfg.gateway_id + (idlen > 6u ? idlen - 6u : 0u));
    const prov_config_t pc = {
        .service_name = service,
        .salt = s_cfg.prov_salt,
        .salt_len = s_cfg.prov_salt_len,
        .verifier = s_cfg.prov_verifier,
        .verifier_len = s_cfg.prov_verifier_len,
        .on_net = gw_app_net_changed,
    };
    if (prov_wifi_start(&pc) != ESP_OK) {
        halt("Wi-Fi start failed");
    }
    if (gw_app_start(&s_cfg) != ESP_OK) {
        halt("gateway start failed");
    }
    ESP_LOGI(TAG, "gateway %s running", s_cfg.gateway_id);
}
