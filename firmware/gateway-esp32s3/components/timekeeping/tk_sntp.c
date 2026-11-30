/*
 * tk_sntp.c - boot ID persistence and SNTP wiring for the timekeeping core.
 */
#include "tk_platform.h"

#include <sys/time.h>

#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_timer.h"
#include "nvs.h"
#include "sdkconfig.h"

static const char *TAG = "time";
static tk_sync_cb_t s_cb;

int64_t tk_mono_ms(void)
{
    return esp_timer_get_time() / 1000;
}

esp_err_t tk_platform_init(tk_t *tk)
{
    uint32_t boot_id = 0u;
    nvs_handle_t h;
    esp_err_t err = nvs_open("ab_sys", NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    (void)nvs_get_u32(h, "boot_id", &boot_id); /* absent on first boot */
    boot_id++;
    err = nvs_set_u32(h, "boot_id", boot_id);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    if (err != ESP_OK) {
        return err; /* without a unique boot ID, monotonic stamps could be mis-attributed */
    }
    tk_init(tk, boot_id);
    ESP_LOGI(TAG, "boot id %lu", (unsigned long)boot_id);
    return ESP_OK;
}

/** SNTP callback (lwIP/tcpip context): hand the (mono, utc) pair to the app, quickly. */
static void on_sntp_sync(struct timeval *tv)
{
    const int64_t utc = (int64_t)tv->tv_sec * 1000 + (int64_t)tv->tv_usec / 1000;
    if (s_cb != NULL) {
        s_cb(tk_mono_ms(), utc);
    }
}

esp_err_t tk_sntp_start(tk_sync_cb_t cb)
{
    s_cb = cb;
    esp_sntp_config_t cfg = ESP_NETIF_SNTP_DEFAULT_CONFIG(CONFIG_AB_SNTP_SERVER);
    cfg.sync_cb = on_sntp_sync;
    cfg.start = true;
    return esp_netif_sntp_init(&cfg);
}
