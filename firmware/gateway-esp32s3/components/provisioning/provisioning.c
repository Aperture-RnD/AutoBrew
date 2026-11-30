/*
 * provisioning.c - BLE Wi-Fi provisioning (security2) + STA reconnect with backoff/jitter.
 */
#include "provisioning.h"

#include "ab_util.h"
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "wifi_provisioning/manager.h"
#include "wifi_provisioning/scheme_ble.h"

static const char *TAG = "wifi";

static prov_net_cb_t s_on_net;
static ab_backoff_t s_backoff;
static esp_timer_handle_t s_retry_timer;
static volatile bool s_sta_ready; /* provisioning finished: we own reconnects now */

static void on_retry_timer(void *arg)
{
    (void)arg;
    const esp_err_t err = esp_wifi_connect();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "connect: %s", esp_err_to_name(err));
    }
}

static void schedule_retry(void)
{
    const uint32_t d = ab_backoff_next(&s_backoff, esp_random());
    (void)esp_timer_stop(s_retry_timer);
    if (esp_timer_start_once(s_retry_timer, (uint64_t)d * 1000u) == ESP_OK) {
        ESP_LOGI(TAG, "reconnect in %lu ms", (unsigned long)d);
    }
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        if (s_on_net != NULL) {
            s_on_net(false);
        }
        if (s_sta_ready) {
            schedule_retry();
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ab_backoff_reset(&s_backoff);
        ESP_LOGI(TAG, "got IP");
        if (s_on_net != NULL) {
            s_on_net(true);
        }
    } else if (base == WIFI_PROV_EVENT && id == WIFI_PROV_CRED_FAIL) {
        const wifi_prov_sta_fail_reason_t *r = data;
        ESP_LOGW(TAG, "provisioned network failed (%s); retry from the app",
                 (r != NULL && *r == WIFI_PROV_STA_AUTH_ERROR) ? "auth" : "not found");
    }
}

/** True if the re-provision button is held low for 3 s right after boot. */
static bool reprovision_requested(void)
{
#if CONFIG_AB_REPROVISION_GPIO >= 0
    const gpio_config_t io = {
        .pin_bit_mask = 1ull << CONFIG_AB_REPROVISION_GPIO,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    if (gpio_config(&io) != ESP_OK) {
        return false;
    }
    for (int i = 0; i < 30; i++) {
        if (gpio_get_level(CONFIG_AB_REPROVISION_GPIO) != 0) {
            return false;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    return true;
#else
    return false;
#endif
}

esp_err_t prov_wifi_start(const prov_config_t *cfg)
{
    if (cfg == NULL || cfg->service_name == NULL || cfg->salt == NULL || cfg->verifier == NULL ||
        cfg->salt_len == 0u || cfg->verifier_len == 0u || cfg->salt_len > UINT16_MAX ||
        cfg->verifier_len > UINT16_MAX) {
        return ESP_ERR_INVALID_ARG;
    }
    s_on_net = cfg->on_net;
    ab_backoff_init(&s_backoff, CONFIG_AB_RECONNECT_BASE_MS, CONFIG_AB_RECONNECT_MAX_MS);
    const esp_timer_create_args_t targs = { .callback = on_retry_timer, .name = "wifi_retry" };
    esp_err_t err = esp_timer_create(&targs, &s_retry_timer);
    if (err != ESP_OK) {
        return err;
    }
    if ((err = esp_netif_init()) != ESP_OK) {
        return err;
    }
    err = esp_event_loop_create_default();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        return err;
    }
    if (esp_netif_create_default_wifi_sta() == NULL) {
        return ESP_FAIL;
    }
    const wifi_init_config_t wcfg = WIFI_INIT_CONFIG_DEFAULT();
    if ((err = esp_wifi_init(&wcfg)) != ESP_OK) {
        return err;
    }
    if ((err = esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, on_event, NULL)) != ESP_OK ||
        (err = esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL)) != ESP_OK ||
        (err = esp_event_handler_register(WIFI_PROV_EVENT, WIFI_PROV_CRED_FAIL, on_event, NULL)) != ESP_OK) {
        return err;
    }

    /* Keep the BLE controller memory: ble_central needs it after provisioning. */
    const wifi_prov_mgr_config_t pcfg = {
        .scheme = wifi_prov_scheme_ble,
        .scheme_event_handler = WIFI_PROV_EVENT_HANDLER_NONE,
    };
    if ((err = wifi_prov_mgr_init(pcfg)) != ESP_OK) {
        return err;
    }
    if (reprovision_requested()) {
        ESP_LOGW(TAG, "re-provision button held: clearing stored Wi-Fi network");
        if ((err = wifi_prov_mgr_reset_provisioning()) != ESP_OK) {
            return err;
        }
    }
    bool provisioned = false;
    if ((err = wifi_prov_mgr_is_provisioned(&provisioned)) != ESP_OK) {
        return err;
    }
    if (!provisioned) {
        /* security2 = SRP6a: the phone proves knowledge of the PoP without sending it, and the
         * session is encrypted with AES-GCM. The device stores only salt + verifier. */
        wifi_prov_security2_params_t sec2 = {
            .salt = (const char *)cfg->salt,
            .salt_len = (uint16_t)cfg->salt_len,
            .verifier = (const char *)cfg->verifier,
            .verifier_len = (uint16_t)cfg->verifier_len,
        };
        ESP_LOGI(TAG, "not provisioned: BLE provisioning as '%s' (security2)", cfg->service_name);
        if ((err = wifi_prov_mgr_start_provisioning(WIFI_PROV_SECURITY_2, &sec2, cfg->service_name, NULL)) !=
            ESP_OK) {
            return err;
        }
        wifi_prov_mgr_wait(); /* returns once credentials were applied and the manager stopped */
        wifi_prov_mgr_deinit();
        s_sta_ready = true;
        ESP_LOGI(TAG, "provisioning complete");
        return ESP_OK; /* the manager already started STA and connected */
    }
    wifi_prov_mgr_deinit();
    s_sta_ready = true;
    if ((err = esp_wifi_set_mode(WIFI_MODE_STA)) != ESP_OK || (err = esp_wifi_start()) != ESP_OK) {
        return err;
    }
    return esp_wifi_connect();
}
