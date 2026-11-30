/*
 * gw_config.h - encrypted NVS bring-up and the provisioned gateway configuration.
 *
 * Both NVS partitions ("nvs" runtime data and "gw_cfg" provisioning image) are opened with
 * XTS-AES keys read from the `nvs_keys` partition written by tools/provision_gateway.py. If
 * the keys are missing the gateway refuses to run (fail closed): it never falls back to
 * plaintext NVS and never generates keys that would not match the provisioning image.
 * Nothing in this config is ever logged except IDs and lengths.
 */
#ifndef GW_CONFIG_H
#define GW_CONFIG_H

#include <stddef.h>
#include <stdint.h>

#include "ab_topic.h"
#include "esp_err.h"

#define GW_CFG_PARTITION "gw_cfg"
#define GW_CFG_NAMESPACE "ab_cfg"

typedef struct {
    char gateway_id[AB_ID_BUF_LEN];
    char mqtt_uri[160];
    const char *client_cert; /* PEM, NUL-terminated, static storage */
    const char *client_key;  /* PEM, NUL-terminated, static storage (SECRET) */
    const char *ca_cert;     /* PEM, NUL-terminated, static storage */
    const uint8_t *prov_salt;
    size_t prov_salt_len;
    const uint8_t *prov_verifier;
    size_t prov_verifier_len;
} gw_config_t;

/** Opens "nvs" and "gw_cfg" as encrypted NVS. Fails closed if nvs_keys is not provisioned. */
esp_err_t gw_nvs_init_secure(void);

/** Reads and validates the provisioning image. */
esp_err_t gw_config_load(gw_config_t *out);

#endif /* GW_CONFIG_H */
