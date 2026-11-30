/*
 * ab_util.c - backoff, CRC-32, UUID helpers, secure wipe (see ab_util.h).
 */
#include "ab_util.h"

#include <string.h>

void ab_backoff_init(ab_backoff_t *b, uint32_t base_ms, uint32_t max_ms)
{
    b->base_ms = base_ms == 0u ? 1u : base_ms;
    b->max_ms = max_ms < b->base_ms ? b->base_ms : max_ms;
    b->attempt = 0u;
}

uint32_t ab_backoff_next(ab_backoff_t *b, uint32_t rnd)
{
    /* d = base * 2^attempt, saturating at max_ms without overflowing (shift capped at 31). */
    uint64_t d = (uint64_t)b->base_ms << (b->attempt < 31u ? b->attempt : 31u);
    if (d > b->max_ms) {
        d = b->max_ms;
    } else if (b->attempt < 31u) {
        b->attempt++;
    }
    const uint64_t half = d / 2u;
    return (uint32_t)(half + (uint64_t)rnd % (d - half + 1u));
}

void ab_backoff_reset(ab_backoff_t *b)
{
    b->attempt = 0u;
}

uint32_t ab_crc32(uint32_t crc, const void *data, size_t len)
{
    const uint8_t *p = data;
    crc = ~crc;
    for (size_t i = 0u; i < len; i++) {
        crc ^= p[i];
        for (unsigned k = 0u; k < 8u; k++) {
            crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
        }
    }
    return ~crc;
}

/** Lower-case hex digit value, or -1. */
static int hexval(char c)
{
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    return -1;
}

bool ab_uuid_parse(const char *s, size_t len, uint8_t out[16])
{
    if (s == NULL || len != 36u) {
        return false;
    }
    size_t o = 0u;
    for (size_t i = 0u; i < 36u;) {
        if (i == 8u || i == 13u || i == 18u || i == 23u) {
            if (s[i] != '-') {
                return false;
            }
            i++;
            continue;
        }
        const int hi = hexval(s[i]);
        const int lo = hexval(s[i + 1u]);
        if (hi < 0 || lo < 0 || o >= 16u) {
            return false;
        }
        out[o++] = (uint8_t)((hi << 4) | lo);
        i += 2u;
    }
    return o == 16u;
}

void ab_uuid_format(const uint8_t in[16], char buf[37])
{
    static const char hex[] = "0123456789abcdef";
    size_t p = 0u;
    for (size_t i = 0u; i < 16u; i++) {
        if (i == 4u || i == 6u || i == 8u || i == 10u) {
            buf[p++] = '-';
        }
        buf[p++] = hex[in[i] >> 4];
        buf[p++] = hex[in[i] & 0xfu];
    }
    buf[p] = '\0';
}

void ab_uuid_v4_from_random(uint8_t bytes[16])
{
    bytes[6] = (uint8_t)((bytes[6] & 0x0fu) | 0x40u);
    bytes[8] = (uint8_t)((bytes[8] & 0x3fu) | 0x80u);
}

bool ab_uuid_is_v4_or_v7(const char *s, size_t len)
{
    uint8_t b[16];
    if (!ab_uuid_parse(s, len, b)) {
        return false;
    }
    const uint8_t ver = (uint8_t)(b[6] >> 4);
    const uint8_t var = (uint8_t)(b[8] >> 6);
    return (ver == 4u || ver == 7u) && var == 2u;
}

void ab_wipe(void *p, size_t n)
{
    volatile uint8_t *v = p;
    while (n-- > 0u) {
        *v++ = 0u;
    }
}
