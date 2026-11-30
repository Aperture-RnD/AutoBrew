/*
 * Host-side tests for autobrew_protocol.h (round trips, frame sizes, 0.0001 fixed-point
 * ranges, alert-rule semantics, and rejection of malformed / malicious frames). Build and
 * run on any host C11 compiler:
 *   gcc -std=c11 -Wall -Wextra -Wpedantic -Werror -I firmware/protocol \
 *       firmware/protocol/test/test_protocol.c -o build/test_protocol && build/test_protocol
 * Phase 2F/2G may port these cases to ztest / Unity.
 *
 * The RULE_VECTORS table below is ALSO parsed and executed by shared/test/rules.test.ts
 * against the TypeScript evaluateRule(), so the C and TS rule semantics cannot drift.
 * Keep one RV(...) per line.
 */
#include "autobrew_protocol.h"

#include <stdio.h>

static int failures;

#define CHECK(cond)                                                              \
    do {                                                                         \
        if (!(cond)) {                                                           \
            fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #cond); \
            failures++;                                                          \
        }                                                                        \
    } while (0)

static const uint8_t CMD_ID[16] = { 0x0f, 0x8f, 0xad, 0x5b, 0xd9, 0xcb, 0x46, 0x9f,
                                    0xa1, 0x65, 0x70, 0x86, 0x77, 0x28, 0x95, 0x0e };

/** A full-size telemetry frame round-trips and has the documented maximum length. */
static void test_telemetry(void)
{
    struct ab_telemetry t = { .node_uid = 0x1a2b3c4d5e6f7081ull, .seq = 42u, .sample_age_ms = 120u,
                              .faults = (uint16_t)(1u << AB_FAULT_BIT_SENSOR_FAULT), .mode = AB_MODE_AUTO,
                              .n_channels = AB_MAX_CHANNELS, .n_outputs = AB_MAX_OUTPUTS };
    struct ab_telemetry d;
    uint8_t buf[AB_FRAME_MAX_LEN];
    for (uint8_t i = 0; i < AB_MAX_CHANNELS; i++) {
        t.channels[i] = (struct ab_channel){ i, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_OK, -201251 + i };
    }
    t.channels[6] = (struct ab_channel){ 6, AB_KIND_SPECIFIC_GRAVITY, AB_UNIT_SG, AB_CH_OK, 10123 }; /* 1.0123 */
    t.channels[7] = (struct ab_channel){ 7, AB_KIND_SPECIFIC_GRAVITY, AB_UNIT_SG, AB_CH_FAULT, 0 };
    t.outputs[0] = (struct ab_output){ 0, AB_OUT_LED, AB_OUTPUT_ON, 10u };
    t.outputs[1] = (struct ab_output){ 1, AB_OUT_RGB_LED, AB_OUTPUT_ON, 20u };
    t.outputs[2] = (struct ab_output){ 2, AB_OUT_DISPLAY, AB_OUTPUT_ON, 30u };
    t.outputs[3] = (struct ab_output){ 3, AB_OUT_BUZZER, AB_OUTPUT_ON, 0u };
    size_t n = ab_telemetry_encode(&t, buf, sizeof buf);
    CHECK(n == AB_TELEMETRY_MAX_LEN);
    CHECK(ab_telemetry_decode(buf, n, &d));
    CHECK(d.node_uid == t.node_uid && d.seq == 42u && d.channels[0].value_e4 == -201251);
    CHECK(d.channels[6].value_e4 == 10123 && d.outputs[2].level == 30u && d.faults == t.faults);

    /* Truncated, trailing byte, wrong version, wrong type. */
    CHECK(!ab_telemetry_decode(buf, n - 1u, &d));
    uint8_t big[AB_FRAME_MAX_LEN + 1];
    memcpy(big, buf, n);
    big[n] = 0u;
    CHECK(!ab_telemetry_decode(big, n + 1u, &d));
    buf[0] = 2u;
    CHECK(!ab_telemetry_decode(buf, n, &d));
    buf[0] = AB_PROTO_VERSION;
    buf[1] = AB_MSG_STATE;
    CHECK(!ab_telemetry_decode(buf, n, &d));
    buf[1] = AB_MSG_TELEMETRY;

    /* 0.0001 range edges: 150.0000 degC ok, 150.0001 rejected; SG below 0.9500 rejected. */
    t.channels[0].value_e4 = 1500000;
    CHECK(ab_telemetry_encode(&t, buf, sizeof buf) > 0u);
    t.channels[0].value_e4 = 1500001;
    CHECK(ab_telemetry_encode(&t, buf, sizeof buf) == 0u);
    t.channels[0].value_e4 = 0;
    t.channels[6].value_e4 = 9499;
    CHECK(ab_telemetry_encode(&t, buf, sizeof buf) == 0u);
    t.channels[6].value_e4 = 10123;

    /* Wrong unit, duplicate channel index, unknown fault bit, retired fault bit. */
    t.channels[0].unit = AB_UNIT_HPA;
    CHECK(ab_telemetry_encode(&t, buf, sizeof buf) == 0u);
    t.channels[0].unit = AB_UNIT_DEGC;
    n = ab_telemetry_encode(&t, buf, sizeof buf);
    CHECK(n > 0u);
    buf[AB_TELEMETRY_FIXED_LEN + AB_CHANNEL_REC_LEN] = 0u; /* channel[1].ch = 0 -> duplicate */
    CHECK(!ab_telemetry_decode(buf, n, &d));
    t.faults = (uint16_t)(1u << 15);
    CHECK(ab_telemetry_encode(&t, buf, sizeof buf) == 0u);
    t.faults = (uint16_t)(1u << 2); /* interlock_tripped, retired by ADR-0007 */
    CHECK(ab_telemetry_encode(&t, buf, sizeof buf) == 0u);

    /* Retired actuator output kinds (relay 2 .. valve 7, generic 9) are unknown. */
    t.faults = 0u;
    for (uint8_t k = 2u; k <= 9u; k++) {
        bool lvl;
        if (k == AB_OUT_BUZZER) { continue; }
        CHECK(!ab_output_kind_info(k, &lvl));
        t.outputs[0].kind = k;
        t.outputs[0].level = 0u;
        CHECK(ab_telemetry_encode(&t, buf, sizeof buf) == 0u);
    }
    t.outputs[0] = (struct ab_output){ 0, AB_OUT_BUZZER, AB_OUTPUT_ON, 50u }; /* buzzer has no level */
    CHECK(ab_telemetry_encode(&t, buf, sizeof buf) == 0u);
    t.outputs[0] = (struct ab_output){ 0, AB_OUT_LED, AB_OUTPUT_ON, 10u };

    /* Buffer too small. */
    CHECK(ab_telemetry_encode(&t, buf, 20u) == 0u);
}

/** Every catalog bound fits int32 at 0.0001 resolution, with light at 200 000 lx included. */
static void test_ranges(void)
{
    uint8_t unit;
    int32_t lo, hi;
    CHECK(ab_channel_kind_info(AB_KIND_LIGHT, &unit, &lo, &hi) && hi == 2000000000 && unit == AB_UNIT_LUX);
    CHECK(ab_channel_kind_info(AB_KIND_GENERIC, &unit, &lo, &hi) && lo == -AB_VALUE_ABS_MAX_E4 && hi == AB_VALUE_ABS_MAX_E4);
    CHECK(ab_channel_kind_info(AB_KIND_SPECIFIC_GRAVITY, &unit, &lo, &hi) && lo == 9500 && hi == 12000);
    for (uint8_t k = 1u; k <= AB_KIND_GENERIC; k++) {
        CHECK(ab_channel_kind_info(k, &unit, &lo, &hi) && lo >= -AB_VALUE_ABS_MAX_E4 && hi <= AB_VALUE_ABS_MAX_E4 && lo < hi);
    }
    CHECK(AB_VALUE_SCALE == 10000);
}

/** Commands: every type round-trips; malformed and out-of-range commands are rejected. */
static void test_commands(void)
{
    struct ab_cmd c = { .target_uid = 0x1a2b3c4d5e6f7081ull, .seq = 8u, .ttl_ms = 30000u, .type = AB_CMD_SET_RULE };
    struct ab_cmd d;
    uint8_t buf[AB_CMD_MAX_LEN + 8u];
    memcpy(c.cmd_id, CMD_ID, 16u);
    c.p.set_rule = (struct ab_rule){ 0u, 0u, AB_TRIGGER_OUTSIDE, 1u, 175000, 210125, 5000 };
    size_t n = ab_cmd_encode(&c, buf, sizeof buf);
    CHECK(n == AB_CMD_MAX_LEN);
    CHECK(ab_cmd_decode(buf, n, &d) == AB_OK);
    CHECK(d.p.set_rule.low_e4 == 175000 && d.p.set_rule.high_e4 == 210125 && d.p.set_rule.hysteresis_e4 == 5000);
    CHECK(d.p.set_rule.trigger == AB_TRIGGER_OUTSIDE && memcmp(d.cmd_id, CMD_ID, 16u) == 0);

    /* Length must be exact for the type. */
    CHECK(ab_cmd_decode(buf, n - 1u, &d) == AB_REASON_INVALID);
    buf[n] = 0u;
    CHECK(ab_cmd_decode(buf, n + 1u, &d) == AB_REASON_INVALID);

    /* Unknown type is "unsupported"; a header for another message type is "invalid". */
    buf[36] = 99u;
    CHECK(ab_cmd_decode(buf, n, &d) == AB_REASON_UNSUPPORTED);
    /* startPairing is gateway-executed: a node that receives it on air rejects it. */
    buf[36] = AB_CMD_START_PAIRING;
    CHECK(ab_cmd_decode(buf, AB_CMD_FIXED_LEN, &d) == AB_REASON_UNSUPPORTED);
    buf[36] = AB_CMD_SET_RULE;
    buf[1] = AB_MSG_ACK;
    CHECK(ab_cmd_decode(buf, n, &d) == AB_REASON_INVALID);
    buf[1] = AB_MSG_CMD;

    /* Rule validation: zero hysteresis, unknown trigger, unused threshold not zero,
       empty clear band, threshold beyond +-200 000. */
    c.p.set_rule.hysteresis_e4 = 0;
    CHECK(ab_cmd_encode(&c, buf, sizeof buf) == 0u);
    c.p.set_rule.hysteresis_e4 = 5000;
    c.p.set_rule.trigger = 3u;
    CHECK(ab_cmd_validate(&c) == AB_REASON_OUT_OF_RANGE);
    c.p.set_rule = (struct ab_rule){ 0u, 0u, AB_TRIGGER_ABOVE, 1u, 1, 210125, 5000 };
    CHECK(ab_cmd_validate(&c) == AB_REASON_OUT_OF_RANGE);
    c.p.set_rule.low_e4 = 0;
    CHECK(ab_cmd_validate(&c) == AB_OK);
    c.p.set_rule = (struct ab_rule){ 0u, 0u, AB_TRIGGER_BELOW, 1u, 100000, 1, 5000 };
    CHECK(ab_cmd_validate(&c) == AB_REASON_OUT_OF_RANGE);
    c.p.set_rule = (struct ab_rule){ 0u, 0u, AB_TRIGGER_OUTSIDE, 1u, 100000, 110000, 5000 }; /* span == 2h */
    CHECK(ab_cmd_validate(&c) == AB_REASON_OUT_OF_RANGE);
    c.p.set_rule = (struct ab_rule){ 0u, 0u, AB_TRIGGER_OUTSIDE, 1u, -AB_VALUE_ABS_MAX_E4, AB_VALUE_ABS_MAX_E4, AB_RULE_HYST_MAX_E4 };
    CHECK(ab_cmd_validate(&c) == AB_OK); /* 64-bit span: no overflow */
    c.p.set_rule.high_e4 = INT32_MAX;
    CHECK(ab_cmd_validate(&c) == AB_REASON_OUT_OF_RANGE);

    /* setOutput: level while off is out of range; valid one round-trips. */
    c.type = AB_CMD_SET_OUTPUT;
    c.p.set_output.output = 1u;
    c.p.set_output.state = AB_OUTPUT_OFF;
    c.p.set_output.level = 50u;
    CHECK(ab_cmd_validate(&c) == AB_REASON_OUT_OF_RANGE);
    c.p.set_output.state = AB_OUTPUT_ON;
    n = ab_cmd_encode(&c, buf, sizeof buf);
    CHECK(n == AB_CMD_FIXED_LEN + 4u && ab_cmd_decode(buf, n, &d) == AB_OK && d.p.set_output.level == 50u);
    buf[AB_CMD_FIXED_LEN] = AB_MAX_OUTPUTS; /* output index 4 */
    CHECK(ab_cmd_decode(buf, n, &d) == AB_REASON_OUT_OF_RANGE);

    /* Expired (ttl 0), TTL beyond max, and seq 0. */
    c.ttl_ms = 0u;
    CHECK(ab_cmd_validate(&c) == AB_REASON_EXPIRED);
    c.ttl_ms = AB_CMD_TTL_MAX_MS + 1u;
    CHECK(ab_cmd_validate(&c) == AB_REASON_INVALID);
    c.ttl_ms = 1000u;
    c.seq = 0u;
    CHECK(ab_cmd_validate(&c) == AB_REASON_INVALID);
    c.seq = 8u;

    /* requestState has no payload; report interval bounds; startPairing refused by the encoder. */
    c.type = AB_CMD_REQUEST_STATE;
    n = ab_cmd_encode(&c, buf, sizeof buf);
    CHECK(n == AB_CMD_FIXED_LEN && ab_cmd_decode(buf, n, &d) == AB_OK);
    c.type = AB_CMD_SET_REPORT_INTERVAL;
    c.p.set_report_interval.interval_s = 4u;
    CHECK(ab_cmd_validate(&c) == AB_REASON_OUT_OF_RANGE);
    c.type = AB_CMD_START_PAIRING;
    CHECK(ab_cmd_validate(&c) == AB_REASON_UNSUPPORTED && ab_cmd_encode(&c, buf, sizeof buf) == 0u);

    /* Replay classification. */
    c.seq = 8u;
    CHECK(ab_cmd_replay_check(7u, CMD_ID, &c) == AB_REPLAY_NEW);
    CHECK(ab_cmd_replay_check(8u, CMD_ID, &c) == AB_REPLAY_DUPLICATE);
    CHECK(ab_cmd_replay_check(9u, CMD_ID, &c) == AB_REPLAY_STALE);
    uint8_t other[16] = { 0 };
    CHECK(ab_cmd_replay_check(8u, other, &c) == AB_REPLAY_STALE);
}

/** Acks, state and caps round-trip at maximum size; inconsistent acks are rejected. */
static void test_ack_state_caps(void)
{
    struct ab_ack a = { .node_uid = 1u, .seq = 8u, .result = AB_RESULT_APPLIED, .reason = AB_OK,
                        .mode = AB_MODE_MANUAL, .n_outputs = AB_MAX_OUTPUTS, .n_rules = AB_MAX_RULES };
    struct ab_ack ad;
    uint8_t buf[AB_FRAME_MAX_LEN];
    memcpy(a.cmd_id, CMD_ID, 16u);
    for (uint8_t i = 0; i < AB_MAX_OUTPUTS; i++) {
        a.outputs[i] = (struct ab_output){ i, AB_OUT_LED, AB_OUTPUT_OFF, 0u };
        a.rules[i] = (struct ab_rule){ i, i, AB_TRIGGER_ABOVE, 1u, 0, 190000, 5000 };
    }
    size_t n = ab_ack_encode(&a, buf, sizeof buf);
    CHECK(n == AB_ACK_MAX_LEN && n + 3u <= AB_ATT_MTU_MIN);
    CHECK(ab_ack_decode(buf, n, &ad) && ad.n_rules == AB_MAX_RULES && ad.rules[3].high_e4 == 190000);
    a.reason = AB_REASON_REPLAY; /* applied + reason is inconsistent */
    CHECK(ab_ack_encode(&a, buf, sizeof buf) == 0u);
    a.result = AB_RESULT_REJECTED;
    CHECK(ab_ack_encode(&a, buf, sizeof buf) > 0u);
    a.reason = 7u; /* safety_interlock, retired by ADR-0007 */
    CHECK(ab_ack_encode(&a, buf, sizeof buf) == 0u);
    a.reason = AB_REASON_REPLAY;
    a.rules[1].output = 0u; /* two rules for output 0 */
    CHECK(ab_ack_encode(&a, buf, sizeof buf) == 0u);

    struct ab_state s = { .node_uid = 1u, .cmd_seq = 8u, .report_interval_s = 30u, .mode = AB_MODE_AUTO,
                          .n_outputs = AB_MAX_OUTPUTS, .n_rules = AB_MAX_RULES, .fw_major = 0u, .fw_minor = 1u };
    struct ab_state sd;
    memcpy(s.outputs, a.outputs, sizeof s.outputs);
    for (uint8_t i = 0; i < AB_MAX_RULES; i++) {
        s.rules[i] = (struct ab_rule){ i, i, AB_TRIGGER_BELOW, 1u, 100000, 0, 5000 };
    }
    n = ab_state_encode(&s, buf, sizeof buf);
    CHECK(n == AB_STATE_MAX_LEN && ab_state_decode(buf, n, &sd) && sd.cmd_seq == 8u && sd.fw_minor == 1u);
    CHECK(sd.rules[2].trigger == AB_TRIGGER_BELOW && sd.rules[2].low_e4 == 100000);
    s.report_interval_s = 1u;
    CHECK(ab_state_encode(&s, buf, sizeof buf) == 0u);

    struct ab_caps c = { .node_uid = 1u, .n_channels = 2u, .n_outputs = 1u };
    struct ab_caps cd;
    c.channels[0] = (struct ab_channel_cap){ 0u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC };
    c.channels[1] = (struct ab_channel_cap){ 1u, AB_KIND_AIRLOCK_ACTIVITY, AB_UNIT_PER_MINUTE };
    c.outputs[0] = (struct ab_output_cap){ 0u, AB_OUT_RGB_LED };
    n = ab_caps_encode(&c, buf, sizeof buf);
    CHECK(n == AB_CAPS_FIXED_LEN + 3u * AB_CAP_REC_LEN && ab_caps_decode(buf, n, &cd) && cd.channels[1].kind == AB_KIND_AIRLOCK_ACTIVITY);
    c.channels[1].kind = 200u;
    CHECK(ab_caps_encode(&c, buf, sizeof buf) == 0u);
    c.channels[1].kind = AB_KIND_AIRLOCK_ACTIVITY;
    c.outputs[0].kind = 3u; /* retired heater code */
    CHECK(ab_caps_encode(&c, buf, sizeof buf) == 0u);
}

/* ---- Alert-rule vectors (shared with shared/test/rules.test.ts) ---------------------- */

enum { RV_OK = 0, RV_FAULT = 1, RV_NONE = 2 };
struct rule_vector {
    uint8_t trigger;
    int32_t low_e4, high_e4, hyst_e4;
    uint8_t enabled, status;
    int32_t value_e4;
    uint8_t current, expected;
};
/* RV(trigger, low_e4, high_e4, hysteresis_e4, enabled, channel status, value_e4, current, expected) */
#define RV(trig, lo, hi, h, en, st, v, cur, exp) \
    { AB_TRIGGER_##trig, (lo), (hi), (h), (en), RV_##st, (v), AB_OUTPUT_##cur, AB_OUTPUT_##exp }

static const struct rule_vector RULE_VECTORS[] = {
    RV(ABOVE, 0, 200000, 5000, 1, OK, 200001, OFF, ON),
    RV(ABOVE, 0, 200000, 5000, 1, OK, 200000, OFF, OFF),
    RV(ABOVE, 0, 200000, 5000, 1, OK, 200000, ON, ON),
    RV(ABOVE, 0, 200000, 5000, 1, OK, 195001, ON, ON),
    RV(ABOVE, 0, 200000, 5000, 1, OK, 195000, ON, OFF),
    RV(ABOVE, 0, 200000, 5000, 1, OK, -100000, ON, OFF),
    RV(BELOW, 100000, 0, 5000, 1, OK, 99999, OFF, ON),
    RV(BELOW, 100000, 0, 5000, 1, OK, 100000, OFF, OFF),
    RV(BELOW, 100000, 0, 5000, 1, OK, 104999, ON, ON),
    RV(BELOW, 100000, 0, 5000, 1, OK, 105000, ON, OFF),
    RV(OUTSIDE, 175000, 210125, 5000, 1, OK, 210126, OFF, ON),
    RV(OUTSIDE, 175000, 210125, 5000, 1, OK, 174999, OFF, ON),
    RV(OUTSIDE, 175000, 210125, 5000, 1, OK, 180000, ON, OFF),
    RV(OUTSIDE, 175000, 210125, 5000, 1, OK, 205125, ON, OFF),
    RV(OUTSIDE, 175000, 210125, 5000, 1, OK, 205126, ON, ON),
    RV(OUTSIDE, 175000, 210125, 5000, 1, OK, 179999, ON, ON),
    RV(OUTSIDE, 175000, 210125, 5000, 1, OK, 190000, OFF, OFF),
    RV(OUTSIDE, 175000, 210125, 5000, 1, OK, 209000, OFF, OFF),
    RV(OUTSIDE, 175000, 210125, 5000, 1, FAULT, 0, OFF, ON),
    RV(ABOVE, 0, 200000, 5000, 1, NONE, 0, OFF, ON),
    RV(BELOW, 100000, 0, 5000, 0, OK, 0, ON, OFF),
    RV(BELOW, 100000, 0, 5000, 0, FAULT, 0, ON, OFF),
    RV(OUTSIDE, -2000000000, 2000000000, 10000000, 1, OK, 2000000000, ON, ON),
    RV(OUTSIDE, -2000000000, 2000000000, 10000000, 1, OK, -2000000000, OFF, OFF),
    RV(OUTSIDE, -2000000000, 2000000000, 10000000, 1, OK, 0, ON, OFF),
};

/** ab_rule_eval() matches the documented semantics (and therefore the TS evaluateRule()). */
static void test_rule_eval(void)
{
    for (size_t i = 0; i < sizeof RULE_VECTORS / sizeof RULE_VECTORS[0]; i++) {
        const struct rule_vector *t = &RULE_VECTORS[i];
        struct ab_rule ru = { 0u, 0u, t->trigger, t->enabled, t->low_e4, t->high_e4, t->hyst_e4 };
        struct ab_channel ch = { 0u, AB_KIND_GENERIC, AB_UNIT_DIMENSIONLESS,
                                 t->status == RV_FAULT ? (uint8_t)AB_CH_FAULT : (uint8_t)AB_CH_OK, t->value_e4 };
        CHECK(ab_rule_valid(&ru));
        uint8_t got = ab_rule_eval(&ru, t->status == RV_NONE ? NULL : &ch, t->current);
        if (got != t->expected) {
            fprintf(stderr, "rule vector %u: got %u, expected %u\n", (unsigned)i, (unsigned)got, (unsigned)t->expected);
            failures++;
        }
    }
}

/** Table lookups, UUID layout, pairing constants. */
static void test_tables(void)
{
    static const uint8_t svc[16] = { AB_UUID128_LE(AB_UUID16_SERVICE) };
    CHECK(svc[15] == 0x52u && svc[14] == 0xd9u && svc[13] == 0x00u && svc[12] == 0x01u && svc[0] == 0x01u);
    CHECK(strcmp(ab_channel_kind_name(AB_KIND_SPECIFIC_GRAVITY), "specific_gravity") == 0);
    CHECK(strcmp(ab_unit_name(AB_UNIT_PER_MINUTE), "1/min") == 0);
    CHECK(strcmp(ab_cmd_type_name(AB_CMD_SET_REPORT_INTERVAL), "setReportInterval") == 0);
    CHECK(strcmp(ab_cmd_type_name(AB_CMD_START_PAIRING), "startPairing") == 0);
    CHECK(strcmp(ab_reason_name(AB_REASON_NODE_UNREACHABLE), "node_unreachable") == 0);
    CHECK(strcmp(ab_reason_name(AB_REASON_PAIRING_FAILED), "pairing_failed") == 0);
    CHECK(strcmp(ab_output_kind_name(AB_OUT_RGB_LED), "rgb_led") == 0);
    CHECK(ab_channel_kind_name(0u) == NULL && ab_reason_name(AB_OK) == NULL && ab_reason_name(7u) == NULL);
    CHECK(ab_fault_name(2u) == NULL && ab_output_kind_name(3u) == NULL);
    CHECK(AB_PAIRING_MAX_FAILURES >= 1u && AB_PASSKEY_MAX == 999999u);
    char id[AB_NODE_ID_STR_LEN];
    int len = snprintf(id, sizeof id, AB_NODE_ID_FMT, 0x1a2b3c4d5e6f7081ull);
    CHECK(len == 18 && strcmp(id, "n-1a2b3c4d5e6f7081") == 0);
}

int main(void)
{
    test_telemetry();
    test_ranges();
    test_commands();
    test_ack_state_caps();
    test_rule_eval();
    test_tables();
    if (failures != 0) {
        fprintf(stderr, "%d check(s) failed\n", failures);
        return 1;
    }
    puts("autobrew_protocol: all checks passed");
    return 0;
}
