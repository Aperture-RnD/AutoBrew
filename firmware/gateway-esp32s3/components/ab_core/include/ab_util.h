/*
 * ab_util.h - small pure helpers: exponential backoff with jitter, CRC-32, UUID text<->bytes,
 * and secure memory wiping. No allocation, no OS dependencies (host-testable).
 */
#ifndef AB_UTIL_H
#define AB_UTIL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Exponential backoff with "equal jitter": the n-th delay is uniformly distributed in
 * [d/2, d] where d = min(max_ms, base_ms * 2^n). The jitter de-synchronizes a fleet of
 * gateways reconnecting after a shared outage (thundering herd); the floor d/2 keeps the
 * retry rate bounded. Used for Wi-Fi, MQTT and BLE reconnects.
 */
typedef struct {
    uint32_t base_ms;
    uint32_t max_ms;
    uint8_t attempt;
} ab_backoff_t;

void ab_backoff_init(ab_backoff_t *b, uint32_t base_ms, uint32_t max_ms);
/** Returns the next delay; `rnd` is a uniformly random 32-bit value (esp_random() on target). */
uint32_t ab_backoff_next(ab_backoff_t *b, uint32_t rnd);
/** Call after a successful connection. */
void ab_backoff_reset(ab_backoff_t *b);

/** CRC-32 (IEEE 802.3, reflected 0xEDB88320); chain by passing the previous value. */
uint32_t ab_crc32(uint32_t crc, const void *data, size_t len);

/** Canonical lower-case UUID text (36 chars) -> 16 bytes (RFC 9562 order). Strict. */
bool ab_uuid_parse(const char *s, size_t len, uint8_t out[16]);
/** 16 bytes -> lower-case UUID text; `buf` must hold 37 bytes. */
void ab_uuid_format(const uint8_t in[16], char buf[37]);
/** Shapes 16 random bytes into a version-4 UUID (sets version and variant bits). */
void ab_uuid_v4_from_random(uint8_t bytes[16]);
/**
 * True for the shared CMD_ID_PATTERN: lower-case UUID, version 4 or 7, RFC variant.
 * (`cmdId` / `batchId` on the MQTT wire.)
 */
bool ab_uuid_is_v4_or_v7(const char *s, size_t len);

/** Overwrites memory in a way the compiler cannot elide (passkeys, key material). */
void ab_wipe(void *p, size_t n);

#ifdef __cplusplus
}
#endif

#endif /* AB_UTIL_H */
