/*
 * Unit tests for the AutoBrew node core (control engine, command processing, persisted
 * record codec, sensor-value conversion, passkey generation, simulator).
 *
 * One source, two runners:
 *   - ztest (Zephyr): `west twister -T firmware/node-nrf52840/tests -p native_sim`
 *     (native_sim needs Linux/macOS; on Windows use the host runner).
 *   - host gcc: `node firmware/node-nrf52840/tests/host/run.mjs`
 */
#include "ab_cmd_proc.h"
#include "ab_ctrl.h"
#include "ab_util.h"

#ifdef __ZEPHYR__
#include <zephyr/ztest.h>
#define CHECK(cond) zassert_true((cond), "%s", #cond)
#else
#include <stdio.h>
static int failures;
static int checks;
#define CHECK(cond)                                                                                \
	do {                                                                                       \
		checks++;                                                                          \
		if (!(cond)) {                                                                     \
			fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #cond);   \
			failures++;                                                                \
		}                                                                                  \
	} while (0)
#endif

/* ---- fixtures ------------------------------------------------------------------- */

#define UID 0x1a2b3c4d5e6f7081ull

/** Node layout used by the real firmware: brew temp, ambient temp, ambient RH, 2 LEDs. */
static const struct ab_caps CAPS = {
	.node_uid = UID,
	.n_channels = 3u,
	.n_outputs = 2u,
	.channels = { { 0u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC },
		      { 1u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC },
		      { 2u, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH } },
	.outputs = { { 0u, AB_OUT_LED }, { 1u, AB_OUT_LED } },
};

/** Default: LED0 on while brew temp is outside 18-22 degC (hyst 0.5). LED1 no rule. */
static struct ab_ctrl_cfg default_cfg(void)
{
	struct ab_ctrl_cfg cfg;

	memset(&cfg, 0, sizeof(cfg));
	cfg.report_interval_s = 10u;
	cfg.rule_mask = 1u;
	cfg.rules[0] = (struct ab_rule){ 0u, 0u, AB_TRIGGER_OUTSIDE, 1u, 180000, 220000, 5000 };
	return cfg;
}

struct drive_log {
	uint8_t state[AB_MAX_OUTPUTS];
	int calls;
	int fail_id; /* -1: never fail */
};

static int drive(uint8_t id, uint8_t state, void *user)
{
	struct drive_log *d = user;

	d->calls++;
	if ((int)id == d->fail_id) {
		return -5;
	}
	d->state[id] = state;
	return 0;
}

static void sample3(struct ab_ctrl *c, int32_t brew, uint8_t brew_status)
{
	struct ab_channel chs[3] = {
		{ 0u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, brew_status, brew_status == AB_CH_OK ? brew : 0 },
		{ 1u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_OK, 220000 },
		{ 2u, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH, AB_CH_OK, 550000 },
	};
	uint16_t f = (uint16_t)(brew_status == AB_CH_OK ? 0u : (1u << AB_FAULT_BIT_SENSOR_FAULT));
	(void)ab_ctrl_on_sample(c, chs, 3u, f);
}

static struct ab_rec_store {
	struct ab_persist_rec last;
	int writes;
	int fail;
} store;

static int persist(const struct ab_persist_rec *rec, void *user)
{
	(void)user;
	if (store.fail) {
		return -5;
	}
	store.last = *rec;
	store.writes++;
	return 0;
}

static const uint8_t ID_A[16] = { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16 };
static const uint8_t ID_B[16] = { 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1 };

/** Encodes a command frame with the shared codec. */
static size_t mk_cmd(uint8_t *buf, uint64_t target, const uint8_t id[16], uint32_t seq, struct ab_cmd *c)
{
	c->target_uid = target;
	memcpy(c->cmd_id, id, 16u);
	c->seq = seq;
	c->ttl_ms = 30000u;
	return ab_cmd_encode(c, buf, AB_CMD_MAX_LEN);
}

static struct ab_ctrl ctrl;
static struct ab_cmd_proc proc;
static struct drive_log dl;

static void setup(void)
{
	struct ab_ctrl_cfg d = default_cfg();

	memset(&dl, 0, sizeof(dl));
	dl.fail_id = -1;
	memset(&store, 0, sizeof(store));
	CHECK(ab_ctrl_init(&ctrl, &CAPS, NULL, &d, 60000u, 0, drive, &dl));
	ab_cmd_proc_init(&proc, UID, 0u, NULL, &ctrl, persist, NULL);
}

/* ---- control engine ------------------------------------------------------------- */

/** Boot: AUTO, ruled indicator ON until a sample arrives (fail-loud), unruled OFF. */
static void t_ctrl_boot_fail_loud(void)
{
	setup();
	CHECK(ctrl.mode == AB_MODE_AUTO);
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON);
	CHECK(ctrl.out_state[1] == AB_OUTPUT_OFF);
	CHECK(dl.state[0] == AB_OUTPUT_ON);
	sample3(&ctrl, 200000, AB_CH_OK);
	CHECK(ctrl.out_state[0] == AB_OUTPUT_OFF);
	CHECK(dl.state[0] == AB_OUTPUT_OFF);
	CHECK(ab_ctrl_faults(&ctrl) == 0u);
}

/** The auto rule follows ab_rule_eval() with hysteresis, and a faulted sensor turns it on. */
static void t_ctrl_auto_rule(void)
{
	setup();
	sample3(&ctrl, 200000, AB_CH_OK);
	CHECK(ctrl.out_state[0] == AB_OUTPUT_OFF);
	sample3(&ctrl, 220001, AB_CH_OK); /* above high */
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON && dl.state[0] == AB_OUTPUT_ON);
	sample3(&ctrl, 216000, AB_CH_OK); /* inside hysteresis margin: hold */
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON);
	sample3(&ctrl, 215000, AB_CH_OK); /* cleared by >= 0.5 degC */
	CHECK(ctrl.out_state[0] == AB_OUTPUT_OFF);
	sample3(&ctrl, 179999, AB_CH_OK); /* below low */
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON);
	sample3(&ctrl, 200000, AB_CH_OK);
	sample3(&ctrl, 0, AB_CH_FAULT); /* probe unplugged: fail-loud */
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON);
	CHECK((ab_ctrl_faults(&ctrl) & (1u << AB_FAULT_BIT_SENSOR_FAULT)) != 0u);
	sample3(&ctrl, 200000, AB_CH_OK);
	CHECK(ctrl.out_state[0] == AB_OUTPUT_OFF);
	CHECK(ab_ctrl_faults(&ctrl) == 0u);
}

/** Malformed HAL readings are replaced by fault channels (never trusted). */
static void t_ctrl_bad_sample(void)
{
	struct ab_channel bad[3] = {
		{ 0u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_OK, 2000000 }, /* 200 degC: out of kind range */
		{ 1u, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH, AB_CH_OK, 10 },   /* wrong kind for ch 1 */
		{ 2u, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH, AB_CH_OK, 550000 },
	};
	setup();
	(void)ab_ctrl_on_sample(&ctrl, bad, 3u, 0u);
	CHECK(ctrl.ch[0].status == AB_CH_FAULT && ctrl.ch[0].value_e4 == 0);
	CHECK(ctrl.ch[1].status == AB_CH_FAULT);
	CHECK(ctrl.ch[2].status == AB_CH_OK);
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON);
	(void)ab_ctrl_on_sample(&ctrl, bad, 1u, 0u); /* short sample: missing channels fault */
	CHECK(ctrl.ch[2].status == AB_CH_FAULT);
}

/** Manual holds the override; link loss reverts to AUTO after the timeout only. */
static void t_ctrl_manual_and_link_loss(void)
{
	setup();
	sample3(&ctrl, 230000, AB_CH_OK);
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON);
	CHECK(!ab_ctrl_set_output(&ctrl, 0u, AB_OUTPUT_OFF)); /* refused in AUTO */
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON);
	CHECK(ab_ctrl_link_tick(&ctrl, true, 1000) == false);
	CHECK(ab_ctrl_set_mode(&ctrl, AB_MODE_MANUAL));
	CHECK(ab_ctrl_set_output(&ctrl, 0u, AB_OUTPUT_OFF)); /* silence the alert */
	sample3(&ctrl, 240000, AB_CH_OK);
	CHECK(ctrl.out_state[0] == AB_OUTPUT_OFF && dl.state[0] == AB_OUTPUT_OFF);
	CHECK(!ab_ctrl_link_tick(&ctrl, false, 2000));  /* link lost at t=2 s */
	CHECK(!ab_ctrl_link_tick(&ctrl, false, 61999)); /* 59.999 s: still manual */
	CHECK(ctrl.mode == AB_MODE_MANUAL);
	CHECK(ab_ctrl_link_tick(&ctrl, false, 62000));  /* 60 s: fallback */
	CHECK(ctrl.mode == AB_MODE_AUTO);
	CHECK(ctrl.out_state[0] == AB_OUTPUT_ON && dl.state[0] == AB_OUTPUT_ON); /* alert back */
	CHECK((ab_ctrl_faults(&ctrl) & (1u << AB_FAULT_BIT_LINK_LOSS_FALLBACK)) != 0u);
	/* Link returning does not reset the latched flag. */
	CHECK(!ab_ctrl_link_tick(&ctrl, true, 63000));
	CHECK((ab_ctrl_faults(&ctrl) & (1u << AB_FAULT_BIT_LINK_LOSS_FALLBACK)) != 0u);
	/* In AUTO, link loss never changes anything. */
	CHECK(!ab_ctrl_link_tick(&ctrl, false, 64000));
	CHECK(!ab_ctrl_link_tick(&ctrl, false, 200000));
}

/** Driver errors surface as output_fault and clear once a drive pass succeeds. */
static void t_ctrl_output_fault(void)
{
	setup();
	dl.fail_id = 1;
	sample3(&ctrl, 200000, AB_CH_OK);
	CHECK((ab_ctrl_faults(&ctrl) & (1u << AB_FAULT_BIT_OUTPUT_FAULT)) != 0u);
	dl.fail_id = -1;
	sample3(&ctrl, 200000, AB_CH_OK);
	CHECK((ab_ctrl_faults(&ctrl) & (1u << AB_FAULT_BIT_OUTPUT_FAULT)) == 0u);
}

/** An invalid stored config is never used: defaults + config_invalid. */
static void t_ctrl_invalid_cfg(void)
{
	struct ab_ctrl_cfg d = default_cfg();
	struct ab_ctrl_cfg bad = default_cfg();

	bad.rules[0].high_e4 = 1600000; /* above the temperature kind's max (150 degC) */
	memset(&dl, 0, sizeof(dl));
	dl.fail_id = -1;
	CHECK(!ab_ctrl_cfg_valid(&CAPS, &bad));
	CHECK(ab_ctrl_init(&ctrl, &CAPS, &bad, &d, 60000u, 0, drive, &dl));
	CHECK(ctrl.cfg.rules[0].high_e4 == 220000);
	CHECK((ab_ctrl_faults(&ctrl) & (1u << AB_FAULT_BIT_CONFIG_INVALID)) != 0u);
	bad = default_cfg();
	bad.rule_mask = 0x04u; /* rule for output 2, which this node doesn't have */
	CHECK(!ab_ctrl_cfg_valid(&CAPS, &bad));
	bad = default_cfg();
	bad.rules[1].enabled = 1u; /* garbage in an unused slot */
	CHECK(!ab_ctrl_cfg_valid(&CAPS, &bad));
	bad = default_cfg();
	bad.report_interval_s = 4u;
	CHECK(!ab_ctrl_cfg_valid(&CAPS, &bad));
	d = default_cfg();
	CHECK(ab_ctrl_cfg_valid(&CAPS, &d));
}

/** Telemetry, state and ack frames built from the engine encode with the shared codec. */
static void t_ctrl_frames_encode(void)
{
	struct ab_telemetry t;
	struct ab_state s;
	uint8_t fw[3] = { 0u, 1u, 0u };
	uint8_t buf[AB_FRAME_MAX_LEN];

	setup();
	CHECK(!ab_ctrl_fill_telemetry(&ctrl, UID, 1u, 0u, &t)); /* no sample yet */
	sample3(&ctrl, 200000, AB_CH_OK);
	CHECK(ab_ctrl_fill_telemetry(&ctrl, UID, 1u, 12u, &t));
	CHECK(ab_telemetry_encode(&t, buf, sizeof(buf)) == AB_TELEMETRY_FIXED_LEN + 3u * 8u + 2u * 4u);
	ab_ctrl_fill_state(&ctrl, UID, 7u, fw, &s);
	CHECK(ab_state_encode(&s, buf, sizeof(buf)) == AB_STATE_FIXED_LEN + 2u * 4u + 1u * 16u);
	sample3(&ctrl, 0, AB_CH_FAULT);
	CHECK(ab_ctrl_fill_telemetry(&ctrl, UID, 2u, 12u, &t));
	CHECK(ab_telemetry_encode(&t, buf, sizeof(buf)) > 0u);
}

/* ---- command processing --------------------------------------------------------- */

/** Decodes the ack we produced, proving it is valid on the wire. */
static bool ack_roundtrip(const struct ab_ack *a)
{
	uint8_t buf[AB_ACK_MAX_LEN];
	struct ab_ack d;
	size_t n = ab_ack_encode(a, buf, sizeof(buf));

	return n > 0u && ab_ack_decode(buf, n, &d);
}

/** setMode -> setOutput -> replay/duplicate handling, with persistence before apply. */
static void t_cmd_happy_path_and_replay(void)
{
	uint8_t buf[AB_CMD_MAX_LEN];
	struct ab_cmd c;
	struct ab_ack ack;
	struct ab_cmd_effects fx;
	size_t n;

	setup();
	sample3(&ctrl, 230000, AB_CH_OK); /* alert on */

	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_OUTPUT;
	c.p.set_output.output = 0u;
	c.p.set_output.state = AB_OUTPUT_OFF;
	n = mk_cmd(buf, UID, ID_A, 1u, &c);
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(fx.send_ack && ack.result == AB_RESULT_REJECTED && ack.reason == AB_REASON_WRONG_MODE);
	CHECK(ack.outputs[0].state == AB_OUTPUT_ON); /* ack carries real state */
	CHECK(store.writes == 0 && proc.last_seq == 0u);
	CHECK(ack_roundtrip(&ack));

	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_MODE;
	c.p.set_mode.mode = AB_MODE_MANUAL;
	n = mk_cmd(buf, UID, ID_A, 1u, &c);
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.result == AB_RESULT_APPLIED && ack.mode == AB_MODE_MANUAL && fx.state_changed);
	CHECK(store.writes == 1 && store.last.last_seq == 1u && proc.last_seq == 1u);
	CHECK(ack_roundtrip(&ack));

	/* Duplicate (same seq + id): previous ack re-sent, nothing re-applied or re-persisted. */
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(fx.send_ack && ack.result == AB_RESULT_APPLIED && ack.seq == 1u && store.writes == 1);

	/* Same seq, different id: replay. */
	n = mk_cmd(buf, UID, ID_B, 1u, &c);
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.result == AB_RESULT_REJECTED && ack.reason == AB_REASON_REPLAY);

	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_OUTPUT;
	c.p.set_output.output = 0u;
	c.p.set_output.state = AB_OUTPUT_OFF;
	n = mk_cmd(buf, UID, ID_B, 5u, &c);
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.result == AB_RESULT_APPLIED && ack.outputs[0].state == AB_OUTPUT_OFF);
	CHECK(dl.state[0] == AB_OUTPUT_OFF && proc.last_seq == 5u);

	/* Older seq: replay, state untouched. */
	c.p.set_output.state = AB_OUTPUT_ON;
	n = mk_cmd(buf, UID, ID_A, 4u, &c);
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.reason == AB_REASON_REPLAY && dl.state[0] == AB_OUTPUT_OFF);

	/* setMode auto returns control to the rule immediately. */
	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_MODE;
	c.p.set_mode.mode = AB_MODE_AUTO;
	n = mk_cmd(buf, UID, ID_A, 6u, &c);
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.result == AB_RESULT_APPLIED && ack.mode == AB_MODE_AUTO && ack.outputs[0].state == AB_OUTPUT_ON);
}

/** A command for another node is rejected and changes nothing (isolation). */
static void t_cmd_wrong_target(void)
{
	uint8_t buf[AB_CMD_MAX_LEN];
	struct ab_cmd c;
	struct ab_ack ack;
	struct ab_cmd_effects fx;
	size_t n;

	setup();
	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_MODE;
	c.p.set_mode.mode = AB_MODE_MANUAL;
	n = mk_cmd(buf, UID + 1u, ID_A, 1u, &c);
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.reason == AB_REASON_WRONG_TARGET && ack.node_uid == UID);
	CHECK(ctrl.mode == AB_MODE_AUTO && store.writes == 0 && proc.last_seq == 0u);
}

/** Malformed frames: no ack when unaddressable, `invalid`/`unsupported` otherwise. */
static void t_cmd_malformed(void)
{
	uint8_t buf[AB_CMD_MAX_LEN + 4u];
	struct ab_cmd c;
	struct ab_ack ack;
	struct ab_cmd_effects fx;
	size_t n;

	setup();
	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_REQUEST_STATE;
	n = mk_cmd(buf, UID, ID_A, 3u, &c);
	CHECK(n == AB_CMD_FIXED_LEN);

	ab_cmd_process(&proc, buf, 10u, &ack, &fx); /* truncated fixed part */
	CHECK(!fx.send_ack);
	buf[0] = 2u; /* unknown protocol version */
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(!fx.send_ack);
	buf[0] = AB_PROTO_VERSION;

	buf[n] = 0u; /* trailing byte */
	ab_cmd_process(&proc, buf, n + 1u, &ack, &fx);
	CHECK(fx.send_ack && ack.reason == AB_REASON_INVALID);

	buf[37] = 1u; /* reserved byte */
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.reason == AB_REASON_INVALID);
	buf[37] = 0u;

	buf[36] = AB_CMD_START_PAIRING; /* gateway-only, never on air */
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(fx.send_ack && ack.reason == AB_REASON_UNSUPPORTED);
	buf[36] = 99u;
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.reason == AB_REASON_UNSUPPORTED);
	buf[36] = AB_CMD_REQUEST_STATE;

	buf[32] = 0u; buf[33] = 0u; buf[34] = 0u; buf[35] = 0u; /* ttl 0 = expired */
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(ack.reason == AB_REASON_EXPIRED);

	buf[28] = 0u; buf[29] = 0u; buf[30] = 0u; buf[31] = 0u; /* seq 0: unaddressable */
	ab_cmd_process(&proc, buf, n, &ack, &fx);
	CHECK(!fx.send_ack);
	CHECK(ctrl.mode == AB_MODE_AUTO && store.writes == 0);
}

/** Capability checks: unknown output, level, rule channel and range. */
static void t_cmd_capabilities(void)
{
	uint8_t buf[AB_CMD_MAX_LEN];
	struct ab_cmd c;
	struct ab_ack ack;
	struct ab_cmd_effects fx;
	
	setup();
	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_MODE;
	c.p.set_mode.mode = AB_MODE_MANUAL;
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 1u, &c), &ack, &fx);
	CHECK(ack.result == AB_RESULT_APPLIED);

	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_OUTPUT;
	c.p.set_output.output = 3u; /* node has outputs 0..1 */
	c.p.set_output.state = AB_OUTPUT_ON;
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 2u, &c), &ack, &fx);
	CHECK(ack.reason == AB_REASON_UNSUPPORTED);
	c.p.set_output.output = 1u;
	c.p.set_output.level = 50u; /* on/off driver */
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 3u, &c), &ack, &fx);
	CHECK(ack.reason == AB_REASON_UNSUPPORTED);

	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_RULE;
	c.p.set_rule = (struct ab_rule){ 1u, 5u, AB_TRIGGER_ABOVE, 1u, 0, 270000, 5000 }; /* ch 5 missing */
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 4u, &c), &ack, &fx);
	CHECK(ack.reason == AB_REASON_UNSUPPORTED);
	c.p.set_rule = (struct ab_rule){ 1u, 2u, AB_TRIGGER_ABOVE, 1u, 0, 1000001, 5000 }; /* >100 %RH */
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 5u, &c), &ack, &fx);
	CHECK(ack.reason == AB_REASON_OUT_OF_RANGE);
	CHECK(store.writes == 1);

	/* Valid rule for LED1 on humidity; persisted config includes it. */
	c.p.set_rule = (struct ab_rule){ 1u, 2u, AB_TRIGGER_ABOVE, 1u, 0, 800000, 10000 };
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 6u, &c), &ack, &fx);
	CHECK(ack.result == AB_RESULT_APPLIED && ack.n_rules == 2u);
	CHECK(store.last.cfg.rule_mask == 0x03u && store.last.cfg.rules[1].high_e4 == 800000);
	CHECK(ab_ctrl_cfg_valid(&CAPS, &store.last.cfg));
	CHECK(ack_roundtrip(&ack));

	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_REPORT_INTERVAL;
	c.p.set_report_interval.interval_s = 30u;
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 7u, &c), &ack, &fx);
	CHECK(ack.result == AB_RESULT_APPLIED && fx.interval_changed && ctrl.cfg.report_interval_s == 30u);
	CHECK(store.last.cfg.report_interval_s == 30u);

	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_IDENTIFY;
	c.p.identify.duration_s = 5u;
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 8u, &c), &ack, &fx);
	CHECK(ack.result == AB_RESULT_APPLIED && fx.identify_s == 5u);
}

/** If persisting fails, the command is not applied and the counters don't move. */
static void t_cmd_persist_failure(void)
{
	uint8_t buf[AB_CMD_MAX_LEN];
	struct ab_cmd c;
	struct ab_ack ack;
	struct ab_cmd_effects fx;

	setup();
	store.fail = 1;
	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_MODE;
	c.p.set_mode.mode = AB_MODE_MANUAL;
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 1u, &c), &ack, &fx);
	CHECK(ack.reason == AB_REASON_INTERNAL && ctrl.mode == AB_MODE_AUTO && proc.last_seq == 0u);
}

/** setMode clears a latched link-loss fallback flag. */
static void t_cmd_setmode_clears_fallback(void)
{
	uint8_t buf[AB_CMD_MAX_LEN];
	struct ab_cmd c;
	struct ab_ack ack;
	struct ab_cmd_effects fx;

	setup();
	(void)ab_ctrl_set_mode(&ctrl, AB_MODE_MANUAL);
	(void)ab_ctrl_link_tick(&ctrl, false, 100000);
	CHECK((ab_ctrl_faults(&ctrl) & (1u << AB_FAULT_BIT_LINK_LOSS_FALLBACK)) != 0u);
	memset(&c, 0, sizeof(c));
	c.type = AB_CMD_SET_MODE;
	c.p.set_mode.mode = AB_MODE_AUTO;
	ab_cmd_process(&proc, buf, mk_cmd(buf, UID, ID_A, 1u, &c), &ack, &fx);
	CHECK((ack.faults & (1u << AB_FAULT_BIT_LINK_LOSS_FALLBACK)) == 0u);
}

/* ---- utilities ------------------------------------------------------------------ */

static void t_persist_codec(void)
{
	struct ab_persist_rec r;
	struct ab_persist_rec d;
	uint8_t buf[AB_PERSIST_LEN + 1u];
	size_t n;

	memset(&r, 0, sizeof(r));
	r.last_seq = 0xDEADBEEFu;
	memcpy(r.last_cmd_id, ID_A, 16u);
	r.cfg = default_cfg();
	n = ab_persist_encode(&r, buf, sizeof(buf));
	CHECK(n == AB_PERSIST_LEN);
	CHECK(ab_persist_decode(buf, n, &d));
	CHECK(d.last_seq == r.last_seq && memcmp(d.last_cmd_id, ID_A, 16u) == 0);
	CHECK(d.cfg.rule_mask == 1u && d.cfg.rules[0].low_e4 == 180000 && d.cfg.report_interval_s == 10u);
	CHECK(!ab_persist_decode(buf, n - 1u, &d)); /* length */
	buf[10] ^= 0x01u;                           /* bit flip -> CRC */
	CHECK(!ab_persist_decode(buf, n, &d));
	buf[10] ^= 0x01u;
	CHECK(ab_persist_decode(buf, n, &d));
	CHECK(ab_persist_encode(&r, buf, AB_PERSIST_LEN - 1u) == 0u);
	CHECK(ab_crc16((const uint8_t *)"123456789", 9u) == 0x29B1u); /* CCITT-FALSE check value */
}

static void t_sensor_value(void)
{
	int32_t v = 0;

	CHECK(ab_sensor_value_to_e4(20, 125000, &v) && v == 201250);
	CHECK(ab_sensor_value_to_e4(-5, -500000, &v) && v == -55000);
	CHECK(ab_sensor_value_to_e4(0, 50, &v) && v == 1);    /* 0.00005 rounds up */
	CHECK(ab_sensor_value_to_e4(0, 49, &v) && v == 0);
	CHECK(ab_sensor_value_to_e4(0, -50, &v) && v == -1);
	CHECK(!ab_sensor_value_to_e4(0, 1000000, &v));
	CHECK(!ab_sensor_value_to_e4(200001, 0, &v));
	CHECK(ab_sensor_value_to_e4(200000, 0, &v) && v == AB_VALUE_ABS_MAX_E4);
	CHECK(!ab_sensor_value_to_e4(INT32_MAX, 0, &v));
	CHECK(ab_value_in_kind_range(AB_KIND_TEMPERATURE, -400000));
	CHECK(!ab_value_in_kind_range(AB_KIND_TEMPERATURE, -400001));
	CHECK(!ab_value_in_kind_range(AB_KIND_HUMIDITY, 1000001));
}

struct seq_rng {
	const uint32_t *v;
	int n;
	int i;
};

static int seq_rand(uint32_t *out, void *user)
{
	struct seq_rng *s = user;

	if (s->i >= s->n) {
		return -1;
	}
	*out = s->v[s->i++];
	return 0;
}

static void t_passkey(void)
{
	const uint32_t vals[] = { 0xFFFFFFFFu, 4294000000u, 4293999999u, 123456789u };
	struct seq_rng s = { vals, 4, 0 };
	uint32_t pk = 0u;

	CHECK(ab_passkey_generate(seq_rand, &s, &pk) == 0); /* two rejected, third accepted */
	CHECK(pk == 4293999999u % 1000000u && s.i == 3);
	CHECK(ab_passkey_generate(seq_rand, &s, &pk) == 0 && pk == 456789u);
	CHECK(ab_passkey_generate(seq_rand, &s, &pk) < 0); /* RNG failure propagates */
	CHECK(ab_passkey_generate(NULL, NULL, &pk) < 0);
}

static void t_sim(void)
{
	struct ab_sim a;
	struct ab_sim b;
	struct ab_channel ca[3];
	struct ab_channel cb[3];
	struct ab_ctrl_cfg d = default_cfg();
	int32_t mn = INT32_MAX;
	int32_t mx = INT32_MIN;
	int toggles = 0;
	uint8_t prev;

	ab_sim_init(&a, UID);
	ab_sim_init(&b, UID);
	memset(&dl, 0, sizeof(dl));
	dl.fail_id = -1;
	CHECK(ab_ctrl_init(&ctrl, &CAPS, NULL, &d, 60000u, 0, drive, &dl));
	prev = ctrl.out_state[0];
	for (int i = 0; i < 480; i++) {
		CHECK(ab_sim_sample(&a, &CAPS, ca) == 3u);
		(void)ab_sim_sample(&b, &CAPS, cb);
		CHECK(memcmp(ca, cb, sizeof(ca)) == 0); /* deterministic */
		for (int k = 0; k < 3; k++) {
			CHECK(ab_channel_valid(&ca[k]));
		}
		mn = ca[0].value_e4 < mn ? ca[0].value_e4 : mn;
		mx = ca[0].value_e4 > mx ? ca[0].value_e4 : mx;
		(void)ab_ctrl_on_sample(&ctrl, ca, 3u, 0u);
		toggles += ctrl.out_state[0] != prev;
		prev = ctrl.out_state[0];
	}
	CHECK(mn < 175000 && mx > 225000 - 1000); /* crosses both alert edges */
	CHECK(toggles >= 4);
	a.fault_mask = 1u;
	(void)ab_sim_sample(&a, &CAPS, ca);
	CHECK(ca[0].status == AB_CH_FAULT && ca[0].value_e4 == 0 && ca[1].status == AB_CH_OK);
}

/* ---- runners -------------------------------------------------------------------- */

#define AB_TESTS(X)                                                                                \
	X(t_ctrl_boot_fail_loud)                                                                   \
	X(t_ctrl_auto_rule)                                                                        \
	X(t_ctrl_bad_sample)                                                                       \
	X(t_ctrl_manual_and_link_loss)                                                             \
	X(t_ctrl_output_fault)                                                                     \
	X(t_ctrl_invalid_cfg)                                                                      \
	X(t_ctrl_frames_encode)                                                                    \
	X(t_cmd_happy_path_and_replay)                                                             \
	X(t_cmd_wrong_target)                                                                      \
	X(t_cmd_malformed)                                                                         \
	X(t_cmd_capabilities)                                                                      \
	X(t_cmd_persist_failure)                                                                   \
	X(t_cmd_setmode_clears_fallback)                                                           \
	X(t_persist_codec)                                                                         \
	X(t_sensor_value)                                                                          \
	X(t_passkey)                                                                               \
	X(t_sim)

#ifdef __ZEPHYR__
ZTEST_SUITE(ab_core, NULL, NULL, NULL, NULL, NULL);
#define AB_ZTEST(name)                                                                             \
	ZTEST(ab_core, name)                                                                       \
	{                                                                                          \
		name();                                                                            \
	}
AB_TESTS(AB_ZTEST)
#else
int main(void)
{
#define AB_RUN(name) name();
	AB_TESTS(AB_RUN)
	if (failures != 0) {
		fprintf(stderr, "node core tests: %d of %d checks FAILED\n", failures, checks);
		return 1;
	}
	printf("node core tests: all %d checks passed (17 tests)\n", checks);
	return 0;
}
#endif
