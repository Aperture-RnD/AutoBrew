/*
 * gw_config.c - encrypted NVS init + provisioning image loader (see gw_config.h).
 */
#include "gw_config.h"

#include <string.h>

#include "ab_util.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "nvs.h"
#include "nvs_flash.h"

static const char *TAG = "config";

/* Static storage: esp-mqtt keeps pointers to these for the lifetime of the client. */
static char s_cert[4096];
static char s_key[3072];
static char s_ca[4096];
static uint8_t s_salt[64];
static uint8_t s_verifier[512];

esp_err_t gw_nvs_init_secure(void)
{
    const esp_partition_t *kp =
        esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_NVS_KEYS, "nvs_keys");
    if (kp == NULL) {
        ESP_LOGE(TAG, "nvs_keys partition missing");
        return ESP_ERR_NOT_FOUND;
    }
    nvs_sec_cfg_t cfg;
    esp_err_t err = nvs_flash_read_security_cfg(kp, &cfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "NVS keys not provisioned (%s): run tools/provision_gateway.py and flash its output",
                 esp_err_to_name(err));
        ab_wipe(&cfg, sizeof cfg);
        return err;
    }
    err = nvs_flash_secure_init_partition("nvs", &cfg);
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        /* Runtime NVS unreadable with these keys (e.g. new keys, old plaintext data): reformat.
         * This loses only Wi-Fi credentials and bonds, never the provisioning image. */
        ESP_LOGW(TAG, "runtime NVS reformatted (%s)", esp_err_to_name(err));
        err = nvs_flash_erase_partition("nvs");
        if (err == ESP_OK) {
            err = nvs_flash_secure_init_partition("nvs", &cfg);
        }
    }
    if (err == ESP_OK) {
        err = nvs_flash_secure_init_partition(GW_CFG_PARTITION, &cfg);
    }
    ab_wipe(&cfg, sizeof cfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "encrypted NVS init failed: %s", esp_err_to_name(err));
    }
    return err;
}

/** Reads a PEM blob into `buf` and NUL-terminates it; checks it looks like PEM. */
static esp_err_t read_pem(nvs_handle_t h, const char *key, char *buf, size_t cap)
{
    size_t len = cap - 1u;
    esp_err_t err = nvs_get_blob(h, key, buf, &len);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "missing '%s' (%s)", key, esp_err_to_name(err));
        return err;
    }
    buf[len] = '\0';
    if (len < 64u || strncmp(buf, "-----BEGIN ", 11) != 0 || memchr(buf, '\0', len) != NULL) {
        ESP_LOGE(TAG, "'%s' is not a PEM object", key);
        ab_wipe(buf, cap);
        return ESP_ERR_INVALID_ARG;
    }
    return ESP_OK;
}

static esp_err_t read_bin(nvs_handle_t h, const char *key, uint8_t *buf, size_t cap, size_t *len)
{
    *len = cap;
    const esp_err_t err = nvs_get_blob(h, key, buf, len);
    if (err != ESP_OK || *len == 0u) {
        ESP_LOGE(TAG, "missing '%s'", key);
        return err != ESP_OK ? err : ESP_ERR_INVALID_SIZE;
    }
    return ESP_OK;
}

esp_err_t gw_config_load(gw_config_t *out)
{
    nvs_handle_t h;
    memset(out, 0, sizeof *out);
    esp_err_t err = nvs_open_from_partition(GW_CFG_PARTITION, GW_CFG_NAMESPACE, NVS_READONLY, &h);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "provisioning image not found (%s)", esp_err_to_name(err));
        return err;
    }
    size_t len = sizeof out->gateway_id;
    err = nvs_get_str(h, "gw_id", out->gateway_id, &len);
    if (err == ESP_OK && !ab_id_valid_cstr(out->gateway_id)) {
        ESP_LOGE(TAG, "gw_id is not a valid device ID");
        err = ESP_ERR_INVALID_ARG;
    }
    if (err == ESP_OK) {
        len = sizeof out->mqtt_uri;
        err = nvs_get_str(h, "mqtt_uri", out->mqtt_uri, &len);
        if (err == ESP_OK && strncmp(out->mqtt_uri, "mqtts://", 8) != 0) {
            ESP_LOGE(TAG, "mqtt_uri must use mqtts:// (TLS)");
            err = ESP_ERR_INVALID_ARG;
        }
    }
    if (err == ESP_OK) {
        err = read_pem(h, "client_crt", s_cert, sizeof s_cert);
    }
    if (err == ESP_OK) {
        err = read_pem(h, "client_key", s_key, sizeof s_key);
    }
    if (err == ESP_OK) {
        err = read_pem(h, "ca_crt", s_ca, sizeof s_ca);
    }
    if (err == ESP_OK) {
        err = read_bin(h, "prov_salt", s_salt, sizeof s_salt, &out->prov_salt_len);
    }
    if (err == ESP_OK) {
        err = read_bin(h, "prov_verif", s_verifier, sizeof s_verifier, &out->prov_verifier_len);
    }
    nvs_close(h);
    if (err != ESP_OK) {
        ab_wipe(s_key, sizeof s_key);
        return err;
    }
    out->client_cert = s_cert;
    out->client_key = s_key;
    out->ca_cert = s_ca;
    out->prov_salt = s_salt;
    out->prov_verifier = s_verifier;
    /* Endpoint and credentials are deliberately not logged (threat model TB2 "I"). */
    ESP_LOGI(TAG, "gateway %s provisioned", out->gateway_id);
    return ESP_OK;
}
