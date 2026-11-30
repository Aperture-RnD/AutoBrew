/*
 * test_router.c - command routing isolation and validation, uplink translation.
 *
 * The isolation property under test: a command addressed to node A is only ever turned into
 * a BLE write on A's verified link (and carries A's UID as target_uid); it never reaches B,
 * and gateway-executed commands never produce an on-air frame at all.
 */
#include "fixtures.h"
#include "unity.h"

#include "ab_json.h"
#include "ab_util.h"

static rt_ctx_t rt;
static char topic[160];
static char js[1100];
static rt_cmd_t out;

static void route(const char *node_topic, const char *body)
{
    const size_t tl = fx_topic(topic, sizeof topic, GW_ID, node_topic);
    rt_handle_command(&rt, topic, tl, body, strlen(body), true, NOW_MS, &out);
}

static const char *cmd_for(const char *node, const char *params)
{
    fx_cmd(js, sizeof js, node, CMD_ID_1, 7u, NOW_MS - 1000, NOW_MS + 29000, params);
    return js;
}

/** Decodes out.frame as the node would and checks it targets `uid`. */
static void assert_frame_targets(uint64_t uid)
{
    struct ab_cmd c;
    TEST_ASSERT_EQUAL(AB_OK, ab_cmd_decode(out.frame, out.frame_len, &c));
    TEST_ASSERT_TRUE(c.target_uid == uid);
    TEST_ASSERT_EQUAL_UINT32(7u, c.seq);
}

static void test_command_for_a_goes_only_to_a(void)
{
    fx_router_ab(&rt);
    route(NODE_A, cmd_for(NODE_A, "\"type\":\"setMode\",\"mode\":\"manual\""));
    TEST_ASSERT_EQUAL(RT_CMD_FORWARD, out.action);
    TEST_ASSERT_EQUAL(0, out.slot);
    TEST_ASSERT_TRUE(out.uid == UID_A);
    assert_frame_targets(UID_A);
}

static void test_command_for_b_goes_only_to_b(void)
{
    fx_router_ab(&rt);
    route(NODE_B, cmd_for(NODE_B, "\"type\":\"setOutput\",\"output\":1,\"state\":\"off\""));
    TEST_ASSERT_EQUAL(RT_CMD_FORWARD, out.action);
    TEST_ASSERT_EQUAL(1, out.slot);
    assert_frame_targets(UID_B);
}

static void test_slots_follow_identity_not_position(void)
{
    /* B connects first (slot 0), A second (slot 2): routing must follow the UID. */
    struct ab_caps ca = fx_caps(UID_A), cb = fx_caps(UID_B);
    rt_init(&rt, GW_ID);
    TEST_ASSERT_TRUE(rt_link_up(&rt, 0, UID_B, &cb));
    TEST_ASSERT_TRUE(rt_link_up(&rt, 2, UID_A, &ca));
    route(NODE_A, cmd_for(NODE_A, "\"type\":\"requestState\""));
    TEST_ASSERT_EQUAL(RT_CMD_FORWARD, out.action);
    TEST_ASSERT_EQUAL(2, out.slot);
    assert_frame_targets(UID_A);
}

static void test_disconnected_node_is_unreachable_never_rerouted(void)
{
    fx_router_ab(&rt);
    rt_link_down(&rt, 0); /* A drops; B still connected */
    route(NODE_A, cmd_for(NODE_A, "\"type\":\"setMode\",\"mode\":\"auto\""));
    TEST_ASSERT_EQUAL(RT_CMD_REJECT, out.action);
    TEST_ASSERT_EQUAL(AB_REASON_NODE_UNREACHABLE, out.reason);
    TEST_ASSERT_EQUAL(-1, out.slot);
    TEST_ASSERT_EQUAL_size_t(0u, out.frame_len);

    /* B takes over slot 0 after a reconnect: a command for A still must not go there. */
    struct ab_caps cb = fx_caps(UID_B);
    rt_link_down(&rt, 1);
    TEST_ASSERT_TRUE(rt_link_up(&rt, 0, UID_B, &cb));
    route(NODE_A, cmd_for(NODE_A, "\"type\":\"setMode\",\"mode\":\"auto\""));
    TEST_ASSERT_EQUAL(RT_CMD_REJECT, out.action);
    TEST_ASSERT_EQUAL(AB_REASON_NODE_UNREACHABLE, out.reason);
}

static void test_unknown_node_is_unreachable(void)
{
    fx_router_ab(&rt);
    route(NODE_C, cmd_for(NODE_C, "\"type\":\"identify\",\"durationS\":5"));
    TEST_ASSERT_EQUAL(RT_CMD_REJECT, out.action);
    TEST_ASSERT_EQUAL(AB_REASON_NODE_UNREACHABLE, out.reason);
}

static void test_body_node_must_match_topic_node(void)
{
    fx_router_ab(&rt);
    /* Topic says A, body says B: rejected, nothing written to either link. */
    route(NODE_A, cmd_for(NODE_B, "\"type\":\"setMode\",\"mode\":\"manual\""));
    TEST_ASSERT_EQUAL(RT_CMD_REJECT, out.action);
    TEST_ASSERT_EQUAL(AB_REASON_INVALID, out.reason);
    TEST_ASSERT_EQUAL_STRING(NODE_A, out.node_id); /* ack goes to the topic's node */
    TEST_ASSERT_EQUAL_size_t(0u, out.frame_len);
}

static void test_foreign_gateway_topic_dropped(void)
{
    fx_router_ab(&rt);
    const char *body = cmd_for(NODE_A, "\"type\":\"setMode\",\"mode\":\"manual\"");
    const size_t tl = fx_topic(topic, sizeof topic, "gw-other00000001", NODE_A);
    rt_handle_command(&rt, topic, tl, body, strlen(body), true, NOW_MS, &out);
    TEST_ASSERT_EQUAL(RT_CMD_DROP, out.action);
    /* Wildcards / extra levels / wrong kind are not command topics either. */
    const char *bad[] = { "autobrew/v1/gw/gw-51a000000001/node/+/cmd", "autobrew/v1/gw/gw-51a000000001/node/" NODE_A "/cmd/ack",
                          "autobrew/v1/gw/gw-51a000000001/node/" NODE_A "/cmd/x", "autobrew/v2/gw/gw-51a000000001/node/" NODE_A "/cmd" };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        rt_handle_command(&rt, bad[i], strlen(bad[i]), body, strlen(body), true, NOW_MS, &out);
        TEST_ASSERT_EQUAL(RT_CMD_DROP, out.action);
    }
}

static void test_start_pairing_is_gateway_executed_never_on_air(void)
{
    fx_router_ab(&rt);
    fx_cmd(js, sizeof js, NODE_C, CMD_ID_1, 3u, NOW_MS - 1000, NOW_MS + 149000,
           "\"type\":\"startPairing\",\"passkey\":\"123456\",\"windowS\":120");
    route(NODE_C, js);
    TEST_ASSERT_EQUAL(RT_CMD_PAIR, out.action);
    TEST_ASSERT_EQUAL_size_t(0u, out.frame_len);
    TEST_ASSERT_EQUAL(-1, out.slot);
    TEST_ASSERT_TRUE(out.uid == UID_C);
    TEST_ASSERT_EQUAL_STRING("123456", out.passkey);
    TEST_ASSERT_EQUAL_UINT16(120u, out.window_s);

    /* Even for a CONNECTED node, startPairing is never forwarded over BLE. */
    fx_cmd(js, sizeof js, NODE_A, CMD_ID_1, 3u, NOW_MS - 1000, NOW_MS + 149000,
           "\"type\":\"startPairing\",\"passkey\":\"654321\",\"windowS\":120");
    route(NODE_A, js);
    TEST_ASSERT_EQUAL(RT_CMD_PAIR, out.action);
    TEST_ASSERT_EQUAL_size_t(0u, out.frame_len);
}

static void test_pairing_ttl_must_cover_window(void)
{
    fx_router_ab(&rt);
    fx_cmd(js, sizeof js, NODE_C, CMD_ID_1, 3u, NOW_MS - 1000, NOW_MS + 29000,
           "\"type\":\"startPairing\",\"passkey\":\"123456\",\"windowS\":120");
    route(NODE_C, js);
    TEST_ASSERT_EQUAL(RT_CMD_REJECT, out.action);
    TEST_ASSERT_EQUAL(AB_REASON_INVALID, out.reason);
    TEST_ASSERT_EQUAL_STRING("", out.passkey); /* wiped on rejection */
}

static void test_expired_and_future_commands(void)
{
    fx_router_ab(&rt);
    fx_cmd(js, sizeof js, NODE_A, CMD_ID_1, 7u, NOW_MS - 40000, NOW_MS - 10000, "\"type\":\"requestState\"");
    route(NODE_A, js);
    TEST_ASSERT_EQUAL(RT_CMD_REJECT, out.action);
    TEST_ASSERT_EQUAL(AB_REASON_EXPIRED, out.reason);

    fx_cmd(js, sizeof js, NODE_A, CMD_ID_1, 7u, NOW_MS + 5000, NOW_MS + 35000, "\"type\":\"requestState\"");
    route(NODE_A, js);
    TEST_ASSERT_EQUAL(RT_CMD_REJECT, out.action);
    TEST_ASSERT_EQUAL(AB_REASON_INVALID, out.reason);

    /* Within the 2 s skew allowance: accepted. */
    fx_cmd(js, sizeof js, NODE_A, CMD_ID_1, 7u, NOW_MS + 1500, NOW_MS + 31500, "\"type\":\"requestState\"");
    route(NODE_A, js);
    TEST_ASSERT_EQUAL(RT_CMD_FORWARD, out.action);
}

static void test_remaining_ttl_goes_on_air(void)
{
    fx_router_ab(&rt);
    fx_cmd(js, sizeof js, NODE_A, CMD_ID_1, 7u, NOW_MS - 10000, NOW_MS + 12345, "\"type\":\"requestState\"");
    route(NODE_A, js);
    TEST_ASSERT_EQUAL(RT_CMD_FORWARD, out.action);
    struct ab_cmd c;
    TEST_ASSERT_EQUAL(AB_OK, ab_cmd_decode(out.frame, out.frame_len, &c));
    TEST_ASSERT_EQUAL_UINT32(12345u, c.ttl_ms);
}

static void test_unsynced_clock_drops(void)
{
    fx_router_ab(&rt);
    const char *body = cmd_for(NODE_A, "\"type\":\"requestState\"");
    const size_t tl = fx_topic(topic, sizeof topic, GW_ID, NODE_A);
    rt_handle_command(&rt, topic, tl, body, strlen(body), false, 12345, &out);
    TEST_ASSERT_EQUAL(RT_CMD_DROP, out.action);
}

static void test_schema_strictness(void)
{
    fx_router_ab(&rt);
    const char *bad_params[] = {
        "\"type\":\"setMode\",\"mode\":\"turbo\"",
        "\"type\":\"setMode\",\"mode\":\"auto\",\"extra\":1",          /* unknown field */
        "\"type\":\"setMode\"",                                         /* missing field */
        "\"type\":\"setOutput\",\"output\":0,\"state\":\"off\",\"level\":10", /* level needs on */
        "\"type\":\"setOutput\",\"output\":4,\"state\":\"on\"",
        "\"type\":\"setReportInterval\",\"intervalS\":4",
        "\"type\":\"identify\",\"durationS\":61",
        "\"type\":\"identify\",\"durationS\":5.5",
        "\"type\":\"reboot\"",
        "\"type\":\"setRule\",\"rule\":{\"output\":0,\"ch\":0,\"trigger\":\"above\",\"low\":1,\"high\":30,\"hysteresis\":0.5,\"enabled\":true}",
        "\"type\":\"setRule\",\"rule\":{\"output\":0,\"ch\":0,\"trigger\":\"outside\",\"low\":18,\"high\":19,\"hysteresis\":0.5,\"enabled\":true}",
        "\"type\":\"setRule\",\"rule\":{\"output\":0,\"ch\":0,\"trigger\":\"below\",\"low\":18.00001,\"high\":null,\"hysteresis\":0.5,\"enabled\":true}",
        "\"type\":\"startPairing\",\"passkey\":\"12345\",\"windowS\":120",
    };
    for (size_t i = 0; i < sizeof bad_params / sizeof bad_params[0]; i++) {
        route(NODE_A, cmd_for(NODE_A, bad_params[i]));
        TEST_ASSERT_EQUAL_MESSAGE(RT_CMD_REJECT, out.action, bad_params[i]);
        TEST_ASSERT_EQUAL_MESSAGE(AB_REASON_INVALID, out.reason, bad_params[i]);
        TEST_ASSERT_EQUAL_size_t(0u, out.frame_len);
    }
    /* Duplicate keys are rejected at the JSON layer (not addressable -> drop). */
    const char *dup = "{\"v\":1,\"cmdId\":\"" CMD_ID_1 "\",\"cmdId\":\"" CMD_ID_2 "\",\"nodeId\":\"" NODE_A "\"}";
    route(NODE_A, dup);
    TEST_ASSERT_EQUAL(RT_CMD_DROP, out.action);
    /* v != 1 */
    fx_cmd(js, sizeof js, NODE_A, CMD_ID_1, 7u, NOW_MS - 1000, NOW_MS + 29000, "\"type\":\"requestState\"");
    js[5] = '2';
    route(NODE_A, js);
    TEST_ASSERT_EQUAL(RT_CMD_REJECT, out.action);
    /* bad cmdId / seq: cannot be acked -> drop */
    fx_cmd(js, sizeof js, NODE_A, "0f8fad5b-d9cb-169f-a165-70867728950e", 7u, NOW_MS - 1000, NOW_MS + 29000,
           "\"type\":\"requestState\"");
    route(NODE_A, js);
    TEST_ASSERT_EQUAL(RT_CMD_DROP, out.action);
    fx_cmd(js, sizeof js, NODE_A, CMD_ID_1, 0u, NOW_MS - 1000, NOW_MS + 29000, "\"type\":\"requestState\"");
    route(NODE_A, js);
    TEST_ASSERT_EQUAL(RT_CMD_DROP, out.action);
}

static void test_set_rule_round_trip(void)
{
    fx_router_ab(&rt);
    route(NODE_B, cmd_for(NODE_B, "\"type\":\"setRule\",\"rule\":{\"output\":1,\"ch\":0,\"trigger\":\"outside\","
                                  "\"low\":18.5,\"high\":22.25,\"hysteresis\":0.5,\"enabled\":true}"));
    TEST_ASSERT_EQUAL(RT_CMD_FORWARD, out.action);
    TEST_ASSERT_EQUAL(1, out.slot);
    struct ab_cmd c;
    TEST_ASSERT_EQUAL(AB_OK, ab_cmd_decode(out.frame, out.frame_len, &c));
    TEST_ASSERT_TRUE(c.target_uid == UID_B);
    TEST_ASSERT_EQUAL(AB_CMD_SET_RULE, c.type);
    TEST_ASSERT_EQUAL_INT32(185000, c.p.set_rule.low_e4);
    TEST_ASSERT_EQUAL_INT32(222500, c.p.set_rule.high_e4);
    TEST_ASSERT_EQUAL_INT32(5000, c.p.set_rule.hysteresis_e4);
    TEST_ASSERT_EQUAL_UINT8(AB_TRIGGER_OUTSIDE, c.p.set_rule.trigger);
}

static void test_link_up_rules(void)
{
    struct ab_caps ca = fx_caps(UID_A), cb = fx_caps(UID_B);
    rt_init(&rt, GW_ID);
    TEST_ASSERT_FALSE(rt_link_up(&rt, 0, UID_A, &cb)); /* caps of another node */
    TEST_ASSERT_TRUE(rt_link_up(&rt, 0, UID_A, &ca));
    TEST_ASSERT_FALSE(rt_link_up(&rt, 1, UID_A, &ca)); /* same identity twice */
    TEST_ASSERT_FALSE(rt_link_up(&rt, RT_MAX_LINKS, UID_B, &cb));
    TEST_ASSERT_FALSE(rt_init(&rt, "GW-UPPER"));
}

static void test_gateway_ack_json(void)
{
    char buf[512];
    fx_router_ab(&rt);
    route(NODE_C, cmd_for(NODE_C, "\"type\":\"requestState\""));
    const size_t n = rt_gateway_ack_json(&rt, &out, false, out.reason, NOW_MS, buf, sizeof buf);
    TEST_ASSERT_TRUE(n > 0u);
    TEST_ASSERT_EQUAL_STRING("{\"v\":1,\"gatewayId\":\"" GW_ID "\",\"nodeId\":\"" NODE_C "\",\"cmdId\":\"" CMD_ID_1
                             "\",\"seq\":7,\"ts\":1795000000000,\"origin\":\"gateway\",\"result\":\"rejected\","
                             "\"reason\":\"node_unreachable\"}",
                             buf);
    /* A gateway may never claim `applied` for a node command. */
    TEST_ASSERT_EQUAL_size_t(0u, rt_gateway_ack_json(&rt, &out, true, AB_OK, NOW_MS, buf, sizeof buf));
}

static void test_telemetry_translation_and_uid_check(void)
{
    uint8_t f[AB_FRAME_MAX_LEN];
    char buf[RT_TELEMETRY_JSON_MAX];
    struct ab_telemetry t;
    rt_up_err_t err;
    fx_router_ab(&rt);
    const size_t n = fx_telemetry(UID_A, 9u, 201250, 120u, f, sizeof f);
    /* A frame claiming to be A but arriving on B's link is rejected. */
    TEST_ASSERT_EQUAL(RT_UP_WRONG_UID, rt_check_telemetry(&rt, 1, f, n, &t));
    TEST_ASSERT_EQUAL(RT_UP_NOT_READY, rt_check_telemetry(&rt, 2, f, n, &t));
    TEST_ASSERT_EQUAL(RT_UP_DECODE, rt_check_telemetry(&rt, 0, f, n - 1u, &t));
    TEST_ASSERT_EQUAL(RT_UP_OK, rt_check_telemetry(&rt, 0, f, n, &t));
    const size_t jn = rt_telemetry_json(&rt, NODE_A, &t, NOW_MS, buf, sizeof buf, &err);
    TEST_ASSERT_TRUE(jn > 0u);
    TEST_ASSERT_EQUAL_STRING(
        "{\"v\":1,\"gatewayId\":\"" GW_ID "\",\"nodeId\":\"" NODE_A "\",\"seq\":9,\"ts\":1794999999880,"
        "\"rxTs\":1795000000000,\"mode\":\"auto\",\"channels\":[{\"ch\":0,\"kind\":\"temperature\",\"unit\":\"degC\","
        "\"value\":20.125,\"status\":\"ok\"},{\"ch\":1,\"kind\":\"specific_gravity\",\"unit\":\"SG\",\"value\":null,"
        "\"status\":\"fault\"}],\"outputs\":[{\"id\":0,\"kind\":\"led\",\"state\":\"on\",\"level\":40}],\"faults\":[]}",
        buf);
    /* Unsynced time (1970) is never published. */
    TEST_ASSERT_EQUAL_size_t(0u, rt_telemetry_json(&rt, NODE_A, &t, 5000, buf, sizeof buf, &err));
    TEST_ASSERT_EQUAL(RT_UP_TIME, err);
}

static void test_node_ack_and_state_json(void)
{
    uint8_t f[AB_FRAME_MAX_LEN];
    char buf[RT_STATE_JSON_MAX];
    rt_up_err_t err;
    fx_router_ab(&rt);
    struct ab_ack a;
    memset(&a, 0, sizeof a);
    a.node_uid = UID_B;
    TEST_ASSERT_TRUE(ab_uuid_parse(CMD_ID_2, 36u, a.cmd_id));
    a.seq = 4u;
    a.result = AB_RESULT_REJECTED;
    a.reason = AB_REASON_WRONG_MODE;
    a.mode = AB_MODE_AUTO;
    a.n_outputs = 1u;
    a.outputs[0] = (struct ab_output){ 1u, AB_OUT_BUZZER, AB_OUTPUT_OFF, 0u };
    size_t n = ab_ack_encode(&a, f, sizeof f);
    TEST_ASSERT_TRUE(n > 0u);
    TEST_ASSERT_EQUAL_size_t(0u, rt_node_ack_json(&rt, 0, f, n, NOW_MS, buf, sizeof buf, &err)); /* B's ack on A */
    TEST_ASSERT_EQUAL(RT_UP_WRONG_UID, err);
    TEST_ASSERT_TRUE(rt_node_ack_json(&rt, 1, f, n, NOW_MS, buf, sizeof buf, &err) > 0u);
    TEST_ASSERT_NOT_NULL(strstr(buf, "\"nodeId\":\"" NODE_B "\""));
    TEST_ASSERT_NOT_NULL(strstr(buf, "\"origin\":\"node\",\"result\":\"rejected\",\"reason\":\"wrong_mode\""));
    TEST_ASSERT_NOT_NULL(strstr(buf, "\"reportedState\":{\"mode\":\"auto\",\"outputs\":[{\"id\":1,\"kind\":\"buzzer\","
                                     "\"state\":\"off\"}],\"rules\":[],\"faults\":[]}"));

    struct ab_state s;
    memset(&s, 0, sizeof s);
    s.node_uid = UID_A;
    s.cmd_seq = 6u;
    s.report_interval_s = 60u;
    s.mode = AB_MODE_MANUAL;
    s.fw_major = 1u;
    s.fw_minor = 12u;
    s.fw_patch = 255u;
    s.n_rules = 1u;
    s.rules[0] = (struct ab_rule){ 0u, 0u, AB_TRIGGER_ABOVE, 1u, 0, 250000, 5000 };
    n = ab_state_encode(&s, f, sizeof f);
    TEST_ASSERT_TRUE(n > 0u);
    TEST_ASSERT_TRUE(rt_state_json(&rt, 0, f, n, NOW_MS, buf, sizeof buf, &err) > 0u);
    TEST_ASSERT_NOT_NULL(strstr(buf, "\"fw\":\"1.12.255\",\"proto\":1"));
    TEST_ASSERT_NOT_NULL(strstr(buf, "\"rules\":[{\"output\":0,\"ch\":0,\"trigger\":\"above\",\"low\":null,\"high\":25,"
                                     "\"hysteresis\":0.5,\"enabled\":true}]"));
    TEST_ASSERT_NOT_NULL(strstr(buf, "\"reportIntervalS\":60,\"cmdSeq\":6}"));
    /* A rule on an output the node does not have is inconsistent with caps. */
    s.rules[0].output = 3u;
    n = ab_state_encode(&s, f, sizeof f);
    TEST_ASSERT_EQUAL_size_t(0u, rt_state_json(&rt, 0, f, n, NOW_MS, buf, sizeof buf, &err));
    TEST_ASSERT_EQUAL(RT_UP_CAPS, err);
}

static void test_status_json(void)
{
    char buf[RT_STATUS_JSON_MAX];
    fx_router_ab(&rt);
    TEST_ASSERT_TRUE(rt_status_json(&rt, true, NOW_MS, "0.1.0", 12, buf, sizeof buf) > 0u);
    TEST_ASSERT_EQUAL_STRING("{\"v\":1,\"gatewayId\":\"" GW_ID "\",\"online\":true,\"ts\":1795000000000,\"fw\":\"0.1.0\","
                             "\"buffered\":12,\"nodes\":[\"" NODE_A "\",\"" NODE_B "\"]}",
                             buf);
    TEST_ASSERT_TRUE(rt_status_json(&rt, false, -1, NULL, -1, buf, sizeof buf) > 0u);
    TEST_ASSERT_EQUAL_STRING("{\"v\":1,\"gatewayId\":\"" GW_ID "\",\"online\":false}", buf);
}

/* ---------------------------------- command write retry ------------------------------- */

static void test_write_ok_is_done(void)
{
    fx_router_ab(&rt);
    route(NODE_A, cmd_for(NODE_A, "\"type\":\"setMode\",\"mode\":\"manual\""));
    uint8_t retries = 0u, reason = 0u;
    uint32_t delay = 99u;
    TEST_ASSERT_EQUAL(RT_WR_DONE, rt_write_result(&out, 0, &retries, NOW_MS, 0u, &delay, &reason));
    TEST_ASSERT_EQUAL_UINT8(0u, retries);
}

static void test_queue_full_retries_with_bounded_backoff(void)
{
    fx_router_ab(&rt);
    route(NODE_A, cmd_for(NODE_A, "\"type\":\"setMode\",\"mode\":\"manual\""));
    TEST_ASSERT_EQUAL(RT_CMD_FORWARD, out.action);
    uint8_t retries = 0u, reason = 0u;
    uint32_t delay = 0u;
    const uint32_t expect_base[RT_WRITE_MAX_RETRIES] = { 100u, 200u, 400u, 800u };
    int64_t now = NOW_MS;
    for (uint32_t i = 0u; i < RT_WRITE_MAX_RETRIES; i++) {
        /* jitter = all ones: the largest delay the formula allows */
        TEST_ASSERT_EQUAL(RT_WR_RETRY, rt_write_result(&out, RT_ATT_ERR_INSUFFICIENT_RESOURCES, &retries, now,
                                                       0xFFFFFFFFu, &delay, &reason));
        TEST_ASSERT_EQUAL_UINT8(i + 1u, retries);
        TEST_ASSERT_TRUE(delay >= expect_base[i]);
        TEST_ASSERT_TRUE(delay <= expect_base[i] + expect_base[i] / 2u);
        now += delay;
    }
    /* Retries exhausted: the cloud is told the node is unreachable. */
    TEST_ASSERT_EQUAL(RT_WR_FAIL, rt_write_result(&out, RT_ATT_ERR_INSUFFICIENT_RESOURCES, &retries, now, 0u,
                                                  &delay, &reason));
    TEST_ASSERT_EQUAL(AB_REASON_NODE_UNREACHABLE, reason);
    TEST_ASSERT_EQUAL_UINT8(RT_WRITE_MAX_RETRIES, retries);
}

static void test_other_write_errors_fail_at_once(void)
{
    fx_router_ab(&rt);
    route(NODE_A, cmd_for(NODE_A, "\"type\":\"setMode\",\"mode\":\"manual\""));
    const int errs[] = { 0x05 /* insufficient authentication */, 0x0E /* unlikely */, 0x0D, -1 };
    for (size_t i = 0u; i < sizeof errs / sizeof errs[0]; i++) {
        uint8_t retries = 0u, reason = 0u;
        uint32_t delay = 0u;
        TEST_ASSERT_EQUAL(RT_WR_FAIL, rt_write_result(&out, errs[i], &retries, NOW_MS, 0u, &delay, &reason));
        TEST_ASSERT_EQUAL(AB_REASON_NODE_UNREACHABLE, reason);
        TEST_ASSERT_EQUAL_UINT8(0u, retries);
    }
}

static void test_retry_never_scheduled_past_expiry(void)
{
    fx_router_ab(&rt);
    route(NODE_A, cmd_for(NODE_A, "\"type\":\"setMode\",\"mode\":\"manual\""));
    uint8_t retries = 0u, reason = 0u;
    uint32_t delay = 0u;
    /* 50 ms before expiresAt: even the shortest backoff (100 ms) would land after it. */
    TEST_ASSERT_EQUAL(RT_WR_FAIL, rt_write_result(&out, RT_ATT_ERR_INSUFFICIENT_RESOURCES, &retries,
                                                  out.expires_at_ms - 50, 0u, &delay, &reason));
    TEST_ASSERT_EQUAL(AB_REASON_EXPIRED, reason);
    TEST_ASSERT_EQUAL_UINT8(0u, retries);
}

static void test_refresh_frame_keeps_target_and_shrinks_ttl(void)
{
    fx_router_ab(&rt);
    route(NODE_B, cmd_for(NODE_B, "\"type\":\"setOutput\",\"output\":1,\"state\":\"off\""));
    TEST_ASSERT_EQUAL(RT_CMD_FORWARD, out.action);
    struct ab_cmd before, after;
    TEST_ASSERT_EQUAL(AB_OK, ab_cmd_decode(out.frame, out.frame_len, &before));
    const size_t len = out.frame_len;

    TEST_ASSERT_TRUE(rt_refresh_frame(&out, NOW_MS + 1500));
    TEST_ASSERT_EQUAL_size_t(len, out.frame_len);
    TEST_ASSERT_EQUAL(AB_OK, ab_cmd_decode(out.frame, out.frame_len, &after));
    /* Same node, same command, same seq; only the remaining lifetime is shorter. */
    TEST_ASSERT_TRUE(after.target_uid == UID_B);
    TEST_ASSERT_EQUAL_MEMORY(before.cmd_id, after.cmd_id, sizeof before.cmd_id);
    TEST_ASSERT_EQUAL_UINT32(before.seq, after.seq);
    TEST_ASSERT_EQUAL_UINT8(before.type, after.type);
    TEST_ASSERT_EQUAL_UINT8(before.p.set_output.output, after.p.set_output.output);
    TEST_ASSERT_EQUAL_UINT32(before.ttl_ms - 1500u, after.ttl_ms);

    /* At or after expiresAt nothing may be written, and the frame is left as it was. */
    uint8_t keep[AB_CMD_MAX_LEN];
    memcpy(keep, out.frame, out.frame_len);
    TEST_ASSERT_FALSE(rt_refresh_frame(&out, out.expires_at_ms));
    TEST_ASSERT_EQUAL_MEMORY(keep, out.frame, out.frame_len);

    /* A corrupted frame is refused. */
    out.frame[0] ^= 0xFFu;
    TEST_ASSERT_FALSE(rt_refresh_frame(&out, NOW_MS + 10));
}

void run_router_tests(void)
{
    RUN_TEST(test_write_ok_is_done);
    RUN_TEST(test_queue_full_retries_with_bounded_backoff);
    RUN_TEST(test_other_write_errors_fail_at_once);
    RUN_TEST(test_retry_never_scheduled_past_expiry);
    RUN_TEST(test_refresh_frame_keeps_target_and_shrinks_ttl);
    RUN_TEST(test_command_for_a_goes_only_to_a);
    RUN_TEST(test_command_for_b_goes_only_to_b);
    RUN_TEST(test_slots_follow_identity_not_position);
    RUN_TEST(test_disconnected_node_is_unreachable_never_rerouted);
    RUN_TEST(test_unknown_node_is_unreachable);
    RUN_TEST(test_body_node_must_match_topic_node);
    RUN_TEST(test_foreign_gateway_topic_dropped);
    RUN_TEST(test_start_pairing_is_gateway_executed_never_on_air);
    RUN_TEST(test_pairing_ttl_must_cover_window);
    RUN_TEST(test_expired_and_future_commands);
    RUN_TEST(test_remaining_ttl_goes_on_air);
    RUN_TEST(test_unsynced_clock_drops);
    RUN_TEST(test_schema_strictness);
    RUN_TEST(test_set_rule_round_trip);
    RUN_TEST(test_link_up_rules);
    RUN_TEST(test_gateway_ack_json);
    RUN_TEST(test_telemetry_translation_and_uid_check);
    RUN_TEST(test_node_ack_and_state_json);
    RUN_TEST(test_status_json);
}
