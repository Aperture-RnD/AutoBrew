/*
 * ab_util.c - see ab_util.h.
 */
#include "ab_util.h"

uint16_t ab_crc16(const uint8_t *p, size_t n)
{
	uint16_t crc = 0xFFFFu;

	for (size_t i = 0u; i < n; i++) {
		crc = (uint16_t)(crc ^ (uint16_t)((uint16_t)p[i] << 8));
		for (int b = 0; b < 8; b++) {
			crc = (crc & 0x8000u) != 0u ? (uint16_t)((crc << 1) ^ 0x1021u) : (uint16_t)(crc << 1);
		}
	}
	return crc;
}

size_t ab_persist_encode(const struct ab_persist_rec *rec, uint8_t *buf, size_t cap)
{
	struct ab_wr w = { buf, cap, 0u, false };

	if (cap < AB_PERSIST_LEN) {
		return 0u;
	}
	ab_w_u8(&w, AB_PERSIST_MAGIC);
	ab_w_u8(&w, AB_PERSIST_VERSION);
	ab_w_u16(&w, 0u);
	ab_w_u32(&w, rec->last_seq);
	ab_w_bytes(&w, rec->last_cmd_id, sizeof(rec->last_cmd_id));
	ab_w_u16(&w, rec->cfg.report_interval_s);
	ab_w_u8(&w, rec->cfg.rule_mask);
	ab_w_u8(&w, 0u);
	for (uint8_t i = 0u; i < AB_MAX_OUTPUTS; i++) {
		ab_w_rule(&w, &rec->cfg.rules[i]);
	}
	if (w.err) {
		return 0u;
	}
	ab_w_u16(&w, ab_crc16(buf, w.len));
	return (w.err || w.len != AB_PERSIST_LEN) ? 0u : w.len;
}

bool ab_persist_decode(const uint8_t *buf, size_t len, struct ab_persist_rec *rec)
{
	struct ab_rd r = { buf, len, 0u, false };
	uint8_t magic;
	uint8_t ver;
	uint16_t crc;

	memset(rec, 0, sizeof(*rec));
	if (buf == NULL || len != AB_PERSIST_LEN) {
		return false;
	}
	/* CRC first: never interpret bytes that were torn or bit-flipped. */
	crc = (uint16_t)((uint16_t)buf[len - 2u] | (uint16_t)((uint16_t)buf[len - 1u] << 8));
	if (ab_crc16(buf, len - 2u) != crc) {
		return false;
	}
	magic = ab_r_u8(&r);
	ver = ab_r_u8(&r);
	if (magic != AB_PERSIST_MAGIC || ver != AB_PERSIST_VERSION || ab_r_u16(&r) != 0u) {
		return false;
	}
	rec->last_seq = ab_r_u32(&r);
	ab_r_bytes(&r, rec->last_cmd_id, sizeof(rec->last_cmd_id));
	rec->cfg.report_interval_s = ab_r_u16(&r);
	rec->cfg.rule_mask = ab_r_u8(&r);
	if (ab_r_u8(&r) != 0u) {
		return false;
	}
	for (uint8_t i = 0u; i < AB_MAX_OUTPUTS; i++) {
		ab_r_rule(&r, &rec->cfg.rules[i]);
	}
	(void)ab_r_u16(&r); /* crc, already checked */
	return ab_r_done(&r);
}

bool ab_sensor_value_to_e4(int32_t val1, int32_t val2, int32_t *out_e4)
{
	int64_t micro;
	int64_t e4;

	if (val2 <= -1000000 || val2 >= 1000000) {
		return false;
	}
	micro = (int64_t)val1 * 1000000 + (int64_t)val2;
	/* Round half away from zero: 0.00005 -> 0.0001. Division truncates toward zero. */
	e4 = micro >= 0 ? (micro + 50) / 100 : (micro - 50) / 100;
	if (e4 > AB_VALUE_ABS_MAX_E4 || e4 < -(int64_t)AB_VALUE_ABS_MAX_E4) {
		return false;
	}
	*out_e4 = (int32_t)e4;
	return true;
}

bool ab_value_in_kind_range(uint8_t kind, int32_t v)
{
	uint8_t unit;
	int32_t lo;
	int32_t hi;

	return ab_channel_kind_info(kind, &unit, &lo, &hi) && v >= lo && v <= hi;
}

int ab_passkey_generate(ab_rand32_fn rnd, void *user, uint32_t *out)
{
	/* Largest multiple of 10^6 that fits in 2^32; draws at or above it are rejected. */
	const uint32_t limit = 4294000000u; /* 4294 * 10^6 <= 2^32 - 1 */

	if (rnd == NULL || out == NULL) {
		return -1;
	}
	for (int i = 0; i < 16; i++) {
		uint32_t r = 0u;
		if (rnd(&r, user) != 0) {
			return -2;
		}
		if (r < limit) {
			*out = r % 1000000u;
			return 0;
		}
	}
	return -3;
}

/** xorshift32 step (Marsaglia). State must be non-zero. Not cryptographic: sim only. */
static uint32_t xorshift32(uint32_t *s)
{
	uint32_t x = *s;

	x ^= x << 13;
	x ^= x >> 17;
	x ^= x << 5;
	*s = x;
	return x;
}

void ab_sim_init(struct ab_sim *s, uint64_t seed)
{
	uint32_t folded = (uint32_t)(seed ^ (seed >> 32));

	memset(s, 0, sizeof(*s));
	s->rng = folded != 0u ? folded : 0x2545F491u;
}

/** Baseline and triangle amplitude (ten-thousandths) for a channel of `kind` at `ch`. */
static void sim_profile(uint8_t kind, uint8_t ch, int32_t *base, int32_t *amp)
{
	switch (kind) {
	case AB_KIND_TEMPERATURE:
		/* ch 0 = brew probe: 16.5..22.5 degC. Others = ambient: 20..24 degC. */
		*base = ch == 0u ? 195000 : 220000;
		*amp = ch == 0u ? 30000 : 20000;
		break;
	case AB_KIND_HUMIDITY:
		*base = 550000; /* 55 %RH +- 10 */
		*amp = 100000;
		break;
	default: {
		uint8_t unit;
		int32_t lo;
		int32_t hi;
		if (ab_channel_kind_info(kind, &unit, &lo, &hi)) {
			*base = (int32_t)(((int64_t)lo + (int64_t)hi) / 2);
			*amp = (int32_t)(((int64_t)hi - (int64_t)lo) / 20);
		} else {
			*base = 0;
			*amp = 0;
		}
		break;
	}
	}
}

uint8_t ab_sim_sample(struct ab_sim *s, const struct ab_caps *caps, struct ab_channel *out)
{
	/* Triangle wave, period 240 samples: phase -1..+1 in 1/60 steps. */
	const int32_t period = 240;
	const int32_t t = (int32_t)(s->tick % (uint32_t)period);
	const int32_t tri = t < period / 2 ? t - period / 4 : (3 * period) / 4 - t; /* -60..+60 */

	for (uint8_t i = 0u; i < caps->n_channels; i++) {
		const struct ab_channel_cap *cap = &caps->channels[i];
		int32_t base;
		int32_t amp;
		int32_t lo;
		int32_t hi;
		uint8_t unit;
		int64_t v;
		/* Noise in -500..+500 (+-0.05 units). */
		int32_t noise = (int32_t)(xorshift32(&s->rng) % 1001u) - 500;

		sim_profile(cap->kind, cap->ch, &base, &amp);
		v = (int64_t)base + ((int64_t)amp * tri) / 60 + noise;
		if (!ab_channel_kind_info(cap->kind, &unit, &lo, &hi) || (s->fault_mask & (1u << cap->ch)) != 0u) {
			out[i] = (struct ab_channel){ cap->ch, cap->kind, cap->unit, AB_CH_FAULT, 0 };
			continue;
		}
		v = v < lo ? lo : (v > hi ? hi : v);
		out[i] = (struct ab_channel){ cap->ch, cap->kind, cap->unit, AB_CH_OK, (int32_t)v };
	}
	s->tick++;
	return caps->n_channels;
}
