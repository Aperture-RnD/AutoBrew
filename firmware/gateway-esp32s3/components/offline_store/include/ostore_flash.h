/*
 * ostore_flash.h - ESP-IDF backend for ostore (partition I/O + NVS-persisted tail/dropped).
 */
#ifndef OSTORE_FLASH_H
#define OSTORE_FLASH_H

#include "esp_err.h"
#include "ostore.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OSTORE_PARTITION_LABEL "offline_store"
#define OSTORE_PARTITION_SUBTYPE 0x40

/** Finds the partition, loads tail/dropped from NVS and recovers the ring. NVS must be up. */
esp_err_t ostore_flash_open(ostore_t *st);

/** Saves tail + dropped (call after every consume / quarantine). */
esp_err_t ostore_flash_persist(const ostore_t *st);

#ifdef __cplusplus
}
#endif

#endif /* OSTORE_FLASH_H */
