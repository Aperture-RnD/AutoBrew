/*
 * contract_dump.c - prints every uplink message the gateway produces, built by the
 * PRODUCTION router/backfill code, as `topic<TAB>json` lines. `contract.mjs` feeds each line
 * through the cloud's real ingest core (the code the AWS ingest Lambda runs), so a drift
 * between the C JSON writers and the shared zod schemas fails a test instead of silently
 * dropping readings in the dead-letter queue.
 *
 * The node fixture mirrors the real 2F node: brew temperature (DS18B20), ambient temperature
 * and humidity (SHT30) channels, and two LED indicators.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ab_json.h"
#include "ab_util.h"
#include "backfill.h"
#include "fixtures.h"

#define SECTORS 16u
static uint8_t flash[SECTORS * OS_SECTOR_SIZE];
static int r_read(void *c, uint32_t o, void *b, size_t n) { (void)c; memcpy(b, flash + o, n); return 0; }
static int r_write(void *c, uint32_t o, const void *b, size_t n)
{
    (void)c;
    const uint8_t *p = b;
    for (size_t i = 0; i < n; i++) {
        flash[o + i] &= p[i];
    }
    return 0;
}
static int r_erase(void *c, uint32_t s) { (void)c; memset(flash + s * OS_SECTOR_SIZE, 0xff, OS_SECTOR_SIZE); return 0; }
static const os_flash_t FL = { r_read, r_write, r_erase, NULL, SECTORS };

/** Deterministic "random" bytes for batch IDs (the contract only checks the shape). */
static void rnd16(uint8_t out[16])
{
    static uint8_t ctr;
    for (int i = 0; i < 16; i++) {
        out[i] = (uint8_t)(ctr + i);
    }
    ctr = (uint8_t)(ctr + 16u);
}

/** Capabilities of the real node: 3 channels, 2 LEDs. */
static struct ab_caps real_caps(uint64_t uid)
{
    struct ab_caps c;
    memset(&c, 0, sizeof c);
    c.node_uid = uid;
    c.n_channels = 3u;
    c.channels[0] = (struct ab_channel_cap){ 0u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC };
    c.channels[1] = (struct ab_channel_cap){ 1u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC };
    c.channels[2] = (struct ab_channel_cap){ 2u, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH };
    c.n_outputs = 2u;
    c.outputs[0] = (struct ab_output_cap){ 0u, AB_OUT_LED };
    c.outputs[1] = (struct ab_output_cap){ 1u, AB_OUT_LED };
    return c;
}

/** A real-node telemetry frame; `faulted` marks the SHT30 humidity channel as faulted. */
static size_t real_telemetry(uint64_t uid, uint32_t seq, int32_t brew_e4, bool faulted, uint8_t *buf, size_t cap)
{
    struct ab_telemetry t;
    memset(&t, 0, sizeof t);
    t.node_uid = uid;
    t.seq = seq;
    t.sample_age_ms = 250u;
    t.mode = AB_MODE_AUTO;
    t.n_channels = 3u;
    t.channels[0] = (struct ab_channel){ 0u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_OK, brew_e4 };
    t.channels[1] = (struct ab_channel){ 1u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_OK, 214500 };
    t.channels[2] = faulted ? (struct ab_channel){ 2u, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH, AB_CH_FAULT, 0 }
                            : (struct ab_channel){ 2u, AB_KIND_HUMIDITY, AB_UNIT_PERCENT_RH, AB_CH_OK, 553000 };
    t.n_outputs = 2u;
    t.outputs[0] = (struct ab_output){ 0u, AB_OUT_LED, brew_e4 > 220000 ? AB_OUTPUT_ON : AB_OUTPUT_OFF, 0u };
    t.outputs[1] = (struct ab_output){ 1u, AB_OUT_LED, AB_OUTPUT_OFF, 0u };
    return ab_telemetry_encode(&t, buf, cap);
}

/** Prints `topic<TAB>json`, or a FAIL line the runner treats as an error. */
static void emit(const char *kind, const char *node, const char *json, size_t n)
{
    if (n == 0u) {
        printf("FAIL\t%s\n", kind);
        return;
    }
    if (node == NULL) {
        printf("autobrew/v1/gw/%s/%s\t%.*s\n", GW_ID, kind, (int)n, json);
    } else {
        printf("autobrew/v1/gw/%s/node/%s/%s\t%.*s\n", GW_ID, node, kind, (int)n, json);
    }
}

/**
 * `route` mode (downlink contract): reads `topic<TAB>json<TAB>now_ms` lines on stdin — commands
 * built by the cloud's real sendCommand — routes each through the production
 * rt_handle_command with the topic's node connected on slot 0 (real-node caps), and prints
 * `action<TAB>frame_len<TAB>why` per line.
 */
static int route_mode(void)
{
    static rt_ctx_t rt;
    static char line[4096];
    while (fgets(line, sizeof line, stdin) != NULL) {
        char *topic = line;
        char *json = strchr(topic, '\t');
        char *now = json != NULL ? strchr(json + 1, '\t') : NULL;
        if (json == NULL || now == NULL) {
            printf("FAIL\t0\tbad input line\n");
            continue;
        }
        *json++ = '\0';
        *now++ = '\0';
        /* autobrew/v1/gw/<gw>/node/<node>/cmd → gateway and node IDs. */
        char gw[AB_ID_BUF_LEN] = { 0 };
        char node[AB_ID_BUF_LEN] = { 0 };
        if (sscanf(topic, "autobrew/v1/gw/%32[^/]/node/%32[^/]/cmd", gw, node) != 2 ||
            strncmp(node, "n-", 2) != 0) {
            printf("FAIL\t0\tbad topic\n");
            continue;
        }
        const uint64_t uid = strtoull(node + 2, NULL, 16);
        const struct ab_caps caps = real_caps(uid);
        rt_init(&rt, gw);
        rt_link_up(&rt, 0, uid, &caps);
        rt_cmd_t cmd;
        rt_handle_command(&rt, topic, strlen(topic), json, strlen(json), true, strtoll(now, NULL, 10), &cmd);
        printf("%d\t%u\t%s\n", (int)cmd.action, (unsigned)cmd.frame_len, cmd.why != NULL ? cmd.why : "");
        memset(cmd.passkey, 0, sizeof cmd.passkey);
    }
    return 0;
}

int main(int argc, char **argv)
{
    if (argc > 1 && strcmp(argv[1], "route") == 0) {
        return route_mode();
    }
    static rt_ctx_t rt;
    static char buf[BF_JSON_MAX + 1u];
    uint8_t f[AB_FRAME_MAX_LEN];
    rt_up_err_t err;
    const struct ab_caps ca = real_caps(UID_A);
    rt_init(&rt, GW_ID);
    rt_link_up(&rt, 0, UID_A, &ca);

    /* Telemetry: in range, and out of range with a faulted sensor. */
    for (int k = 0; k < 2; k++) {
        struct ab_telemetry t;
        const size_t n = real_telemetry(UID_A, 10u + (uint32_t)k, k == 0 ? 196250 : 231000, k == 1, f, sizeof f);
        if (rt_check_telemetry(&rt, 0, f, n, &t) != RT_UP_OK) {
            printf("FAIL\ttelemetry-check\n");
            return 1;
        }
        emit("telemetry", NODE_A, buf,
             rt_telemetry_json(&rt, NODE_A, &t, NOW_MS + k * 10000, buf, sizeof buf, &err));
    }

    /* State with the node's default rule: LED 0 on while brew temp is outside 18-22 C. */
    struct ab_state s;
    memset(&s, 0, sizeof s);
    s.node_uid = UID_A;
    s.cmd_seq = 3u;
    s.report_interval_s = 10u;
    s.mode = AB_MODE_AUTO;
    s.fw_major = 0u;
    s.fw_minor = 1u;
    s.fw_patch = 0u;
    s.n_rules = 1u;
    s.rules[0] = (struct ab_rule){ 0u, 0u, AB_TRIGGER_OUTSIDE, 1u, 180000, 220000, 5000 };
    size_t n = ab_state_encode(&s, f, sizeof f);
    emit("state", NODE_A, buf, rt_state_json(&rt, 0, f, n, NOW_MS, buf, sizeof buf, &err));

    /* Node acks: applied (setMode -> manual) and rejected. */
    for (int k = 0; k < 2; k++) {
        struct ab_ack a;
        memset(&a, 0, sizeof a);
        a.node_uid = UID_A;
        (void)ab_uuid_parse(k == 0 ? CMD_ID_1 : CMD_ID_2, 36u, a.cmd_id);
        a.seq = 4u + (uint32_t)k;
        a.result = k == 0 ? AB_RESULT_APPLIED : AB_RESULT_REJECTED;
        a.reason = k == 0 ? AB_OK : AB_REASON_WRONG_MODE;
        a.mode = k == 0 ? AB_MODE_MANUAL : AB_MODE_AUTO;
        a.n_outputs = 2u;
        a.outputs[0] = (struct ab_output){ 0u, AB_OUT_LED, AB_OUTPUT_OFF, 0u };
        a.outputs[1] = (struct ab_output){ 1u, AB_OUT_LED, AB_OUTPUT_OFF, 0u };
        n = ab_ack_encode(&a, f, sizeof f);
        emit("cmd/ack", NODE_A, buf, rt_node_ack_json(&rt, 0, f, n, NOW_MS, buf, sizeof buf, &err));
    }

    /* Gateway ack for startPairing (gateway-executed, never sent over BLE). */
    {
        char js[512];
        char topic[160];
        rt_cmd_t cmd;
        fx_cmd(js, sizeof js, NODE_A, "3f2504e0-4f89-41d3-9a0c-0305e82c3301", 6u, NOW_MS - 1000, NOW_MS + 119000,
               "\"type\":\"startPairing\",\"passkey\":\"000000\",\"windowS\":120");
        const size_t tn = fx_topic(topic, sizeof topic, GW_ID, NODE_A);
        rt_handle_command(&rt, topic, tn, js, strlen(js), true, NOW_MS, &cmd);
        if (cmd.action != RT_CMD_PAIR) {
            printf("FAIL\tstartPairing-route\n");
            return 1;
        }
        emit("cmd/ack", NODE_A, buf, rt_gateway_ack_json(&rt, &cmd, true, AB_OK, NOW_MS, buf, sizeof buf));
    }

    /* Gateway status (retained online message) and the Last Will. */
    emit("status", NULL, buf, rt_status_json(&rt, true, NOW_MS, "0.1.0", 0, buf, sizeof buf));
    emit("status", NULL, buf, rt_status_json(&rt, false, -1, NULL, -1, buf, sizeof buf));

    /* Backfill: readings buffered during an outage, uploaded with original timestamps. */
    {
        static ostore_t st;
        static tk_t tk;
        static bf_window_t w;
        memset(flash, 0xff, sizeof flash);
        if (ostore_open(&st, &FL, 0u, 0u) != OS_OK) {
            printf("FAIL\tostore-open\n");
            return 1;
        }
        tk_init(&tk, 7u);
        tk_on_sync(&tk, 1000, NOW_MS);
        bf_init(&w);
        for (uint32_t i = 0; i < 5u; i++) {
            os_record_t r;
            memset(&r, 0, sizeof r);
            r.flags = OS_FLAG_UTC;
            r.rx_ms = NOW_MS - 300000 + (int64_t)i * 10000;
            r.boot_id = 7u;
            r.frame_len = (uint8_t)real_telemetry(UID_A, 100u + i, 200000 + (int32_t)i * 100, false, r.frame,
                                                  sizeof r.frame);
            if (ostore_append(&st, &r, NULL) != OS_OK) {
                printf("FAIL\tostore-append\n");
                return 1;
            }
        }
        if (bf_plan(&w, &st, &tk, rnd16) != BF_PLAN_READY) {
            printf("FAIL\tbackfill-plan\n");
            return 1;
        }
        emit("backfill", NODE_A, buf, bf_batch_json(&w, 0u, &st, &tk, &rt, buf, sizeof buf));
    }
    return 0;
}
