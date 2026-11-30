/*
 * ostore_flash.c - ESP-IDF backend for the offline store: the raw `offline_store` partition
 * plus the persisted tail/dropped counters in (encrypted) NVS.
 */
#include "ostore_flash.h"

#include "esp_log.h"
#include "esp_partition.h"
#include "nvs.h"

static const char *TAG = "ostore";
#define NVS_NS "ab_store"

static const esp_partition_t *s_part;

static int part_read(void *ctx, uint32_t off, void *buf, size_t len)
{
    return esp_partition_read((const esp_partition_t *)ctx, off, buf, len) == ESP_OK ? 0 : -1;
}

static int part_write(void *ctx, uint32_t off, const void *buf, size_t len)
{
    return esp_partition_write((const esp_partition_t *)ctx, off, buf, len) == ESP_OK ? 0 : -1;
}

static int part_erase(void *ctx, uint32_t sector)
{
    return esp_partition_erase_range((const esp_partition_t *)ctx, (size_t)sector * OS_SECTOR_SIZE, OS_SECTOR_SIZE) ==
                   ESP_OK
               ? 0
               : -1;
}

esp_err_t ostore_flash_open(ostore_t *st)
{
    s_part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, (esp_partition_subtype_t)OSTORE_PARTITION_SUBTYPE,
                                      OSTORE_PARTITION_LABEL);
    if (s_part == NULL) {
        ESP_LOGE(TAG, "partition '%s' not found (check partitions.csv)", OSTORE_PARTITION_LABEL);
        return ESP_ERR_NOT_FOUND;
    }
    if (s_part->size % OS_SECTOR_SIZE != 0u || s_part->erase_size != OS_SECTOR_SIZE) {
        ESP_LOGE(TAG, "partition geometry unsupported");
        return ESP_ERR_INVALID_SIZE;
    }
    uint32_t tail = 0u, dropped = 0u;
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) == ESP_OK) {
        /* Missing keys simply mean first boot (values stay 0). */
        (void)nvs_get_u32(h, "tail", &tail);
        (void)nvs_get_u32(h, "dropped", &dropped);
        nvs_close(h);
    }
    const os_flash_t fl = {
        .read = part_read,
        .write = part_write,
        .erase_sector = part_erase,
        .ctx = (void *)s_part,
        .sectors = (uint32_t)(s_part->size / OS_SECTOR_SIZE),
    };
    if (ostore_open(st, &fl, tail, dropped) != OS_OK) {
        ESP_LOGE(TAG, "scan failed");
        return ESP_FAIL;
    }
    ESP_LOGI(TAG, "capacity %lu records, %lu buffered, %lu dropped", (unsigned long)st->capacity,
             (unsigned long)ostore_count(st), (unsigned long)st->dropped);
    return ESP_OK;
}

esp_err_t ostore_flash_persist(const ostore_t *st)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    err = nvs_set_u32(h, "tail", st->tail);
    if (err == ESP_OK) {
        err = nvs_set_u32(h, "dropped", st->dropped);
    }
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "persist failed: %s", esp_err_to_name(err));
    }
    return err;
}
