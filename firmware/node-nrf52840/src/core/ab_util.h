/*
 * ab_util.h - small pure-C helpers of the AutoBrew node (host- and ztest-tested):
 *   - persisted-record codec (field-by-field, versioned, CRC-protected),
 *   - Zephyr sensor_value (val1 + val2 micro-units) -> int32 ten-thousandths,
 *   - unbiased 6-digit passkey generation from a CSPRNG,
 *   - the deterministic simulated sensor driver.
 */
#ifndef AB_UTIL_H
#define AB_UTIL_H

#include "ab_cmd_proc.h"

#ifdef __cplusplus
extern "C" {
#endif

/* ---- persisted record ------------------------------------------------------------- */

#define AB_PERSIST_MAGIC   0xABu
#define AB_PERSIST_VERSION 1u
/* magic, ver, 0 u16 | last_seq u32 | cmd_id[16] | interval u16 | mask u8 | 0 u8 | 4 rules | crc u16 */
#define AB_PERSIST_LEN (4u + 4u + 16u + 2u + 1u + 1u + AB_MAX_OUTPUTS * AB_RULE_REC_LEN + 2u)

/** CRC-16/CCITT-FALSE over `n` bytes. */
uint16_t ab_crc16(const uint8_t *p, size_t n);

/** Encodes a record into exactly AB_PERSIST_LEN bytes. Returns the length or 0. */
size_t ab_persist_encode(const struct ab_persist_rec *rec, uint8_t *buf, size_t cap);

/**
 * Decodes a record. Checks length, magic, version, reserved bytes and CRC. The config is
 * NOT validated against capabilities here (ab_ctrl_init() does that and falls back to
 * defaults + config_invalid). Returns false on any mismatch.
 */
bool ab_persist_decode(const uint8_t *buf, size_t len, struct ab_persist_rec *rec);

/* ---- sensor values ---------------------------------------------------------------- */

/**
 * Converts a Zephyr struct sensor_value (val1 integer part, val2 millionths, same sign
 * convention as Zephyr) to ten-thousandths, rounding half away from zero.
 * Returns false if |val2| >= 1e6 or the result exceeds AB_VALUE_ABS_MAX_E4.
 */
bool ab_sensor_value_to_e4(int32_t val1, int32_t val2, int32_t *out_e4);

/** True if `v` lies in the plausible range of channel `kind`. */
bool ab_value_in_kind_range(uint8_t kind, int32_t v);

/* ---- passkey ---------------------------------------------------------------------- */

/** Fills *out with 32 random bits from a CSPRNG; returns 0 or a negative errno. */
typedef int (*ab_rand32_fn)(uint32_t *out, void *user);

/**
 * Draws a uniformly distributed passkey 0..999999 by rejection sampling (no modulo bias).
 * Returns 0, or a negative value if the RNG failed or 16 draws were all rejected
 * (probability < 1e-58 with a working RNG).
 */
int ab_passkey_generate(ab_rand32_fn rnd, void *user, uint32_t *out);

/* ---- simulated sensor driver ------------------------------------------------------ */

struct ab_sim {
	uint32_t rng;        /* xorshift32 state, never 0 */
	uint32_t tick;       /* samples taken */
	uint8_t fault_mask;  /* bit ch set: that channel reports a fault (fault injection) */
};

/** Seeds the simulator deterministically (e.g. from the node UID). */
void ab_sim_init(struct ab_sim *s, uint64_t seed);

/**
 * Produces one sample for every capability channel: a slow triangle wave around a
 * kind-specific baseline plus small noise, clamped to the kind's range. Brew temperature
 * (channel 0) swings 16.5..22.5 degC so the default 18-22 degC alert visibly toggles.
 * Returns the number of channels written.
 */
uint8_t ab_sim_sample(struct ab_sim *s, const struct ab_caps *caps, struct ab_channel *out);

#ifdef __cplusplus
}
#endif

#endif /* AB_UTIL_H */
