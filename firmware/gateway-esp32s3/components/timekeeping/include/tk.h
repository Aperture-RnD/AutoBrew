/*
 * tk.h - gateway timekeeping.
 *
 * Readings are stamped at BLE receipt. Until SNTP has synced, the gateway has no UTC, so a
 * reading is stamped with (boot_id, monotonic ms since boot) instead and stored offline.
 * When SNTP syncs, utc = mono + offset becomes known for THIS boot, and every record of this
 * boot is converted at publish time (records are never rewritten). Records from an earlier
 * boot that never synced cannot be placed in time and are reported as dropped - an honest
 * gap is better than a wrong timestamp (the cloud rejects pre-2024 times anyway).
 *
 * The pure core (tk_core.c) is host-tested; tk_sntp.c wires it to esp_netif_sntp and NVS.
 */
#ifndef TK_H
#define TK_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** 2024-01-01T00:00:00Z / 2100-01-01T00:00:00Z (shared/ MIN_EPOCH_MS / MAX_EPOCH_MS). */
#define TK_MIN_EPOCH_MS 1704067200000LL
#define TK_MAX_EPOCH_MS 4102444800000LL

typedef struct {
    uint32_t boot_id;  /* persisted counter, incremented every boot */
    bool synced;       /* offset valid for this boot */
    int64_t offset_ms; /* utc = mono + offset */
} tk_t;

void tk_init(tk_t *tk, uint32_t boot_id);

/** Records an SNTP sync: (monotonic, UTC) pair. Ignored if UTC is implausible. */
bool tk_on_sync(tk_t *tk, int64_t mono_ms, int64_t utc_ms);

/** Current UTC for monotonic time `mono_ms`; false before the first sync. */
bool tk_now(const tk_t *tk, int64_t mono_ms, int64_t *utc_ms);

/**
 * Converts a stored timestamp to UTC: `is_utc` records are taken as-is (range-checked);
 * monotonic records only if they belong to this boot and the clock has synced.
 */
bool tk_to_utc(const tk_t *tk, bool is_utc, int64_t stamp_ms, uint32_t stamp_boot_id, int64_t *utc_ms);

#ifdef __cplusplus
}
#endif

#endif /* TK_H */
