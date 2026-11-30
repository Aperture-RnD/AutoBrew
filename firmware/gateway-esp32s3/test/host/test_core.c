/*
 * test_core.c - strict JSON reader/writer, topics/IDs, backoff, UUID, timekeeping.
 */
#include "fixtures.h"
#include "unity.h"

#include "ab_json.h"
#include "ab_topic.h"
#include "ab_util.h"
#include "tk.h"

static aj_tok_t toks[64];

static int parse(const char *s)
{
    return aj_parse(s, strlen(s), toks, 64u);
}

static void test_json_accepts_valid_and_navigates(void)
{
    const char *s = " {\"a\":1,\"b\":{\"c\":[1,2,{\"d\":null}]},\"e\":\"x\\\"y\",\"f\":true} ";
    TEST_ASSERT_TRUE(parse(s) > 0);
    TEST_ASSERT_EQUAL(AJ_OBJ, toks[0].type);
    TEST_ASSERT_EQUAL_UINT16(4u, toks[0].size);
    const int f = aj_obj_get(s, toks, 0, "f");
    bool b = false;
    TEST_ASSERT_TRUE(f > 0 && aj_get_bool(&toks[f], &b) && b);
    const int bo = aj_obj_get(s, toks, 0, "b");
    TEST_ASSERT_EQUAL(AJ_ARR, toks[aj_obj_get(s, toks, bo, "c")].type);
    TEST_ASSERT_EQUAL(-1, aj_obj_get(s, toks, 0, "zz"));
}

static void test_json_rejects_hostile_input(void)
{
    const char *bad[] = {
        "",
        "[1]",                        /* top level must be an object */
        "{\"a\":1,\"a\":2}",          /* duplicate key */
        "{\"a\":1} x",                /* trailing garbage */
        "{\"a\":01}",                 /* leading zero */
        "{\"a\":1.}",
        "{\"a\":\"\x01\"}",           /* control char */
        "{\"a\":\"\xc3\xa9\"}",       /* non-ASCII */
        "{\"a\\u0062\":1}",           /* escaped key */
        "{\"a\":[[[[[[[1]]]]]]]}",    /* too deep */
        "{\"a\":tru}",
        "{\"a\":1,}",
        "{\"a\" 1}",
        "{\"a\":\"\\x\"}",
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        TEST_ASSERT_EQUAL_MESSAGE(-1, parse(bad[i]), bad[i]);
    }
    /* Token exhaustion fails closed. */
    TEST_ASSERT_EQUAL(-1, aj_parse("{\"a\":[1,2,3,4]}", 15u, toks, 3u));
}

static void test_json_typed_getters(void)
{
    const char *s = "{\"i\":-42,\"f\":1.5,\"e\":1e3,\"p\":20.1250,\"q\":0.00001,\"big\":4294967295,\"s\":\"ab\"}";
    TEST_ASSERT_TRUE(parse(s) > 0);
    int64_t v;
    int32_t e4;
    TEST_ASSERT_TRUE(aj_get_i64(s, &toks[aj_obj_get(s, toks, 0, "i")], -100, 100, &v) && v == -42);
    TEST_ASSERT_FALSE(aj_get_i64(s, &toks[aj_obj_get(s, toks, 0, "f")], -100, 100, &v));
    TEST_ASSERT_FALSE(aj_get_i64(s, &toks[aj_obj_get(s, toks, 0, "e")], -10000, 10000, &v));
    TEST_ASSERT_FALSE(aj_get_i64(s, &toks[aj_obj_get(s, toks, 0, "big")], 0, 100, &v));
    TEST_ASSERT_TRUE(aj_get_e4(s, &toks[aj_obj_get(s, toks, 0, "p")], 2000000000, &e4) && e4 == 201250);
    TEST_ASSERT_TRUE(aj_get_e4(s, &toks[aj_obj_get(s, toks, 0, "f")], 2000000000, &e4) && e4 == 15000);
    TEST_ASSERT_FALSE(aj_get_e4(s, &toks[aj_obj_get(s, toks, 0, "q")], 2000000000, &e4));
    TEST_ASSERT_FALSE(aj_get_e4(s, &toks[aj_obj_get(s, toks, 0, "e")], 2000000000, &e4));
    char buf[3];
    TEST_ASSERT_TRUE(aj_get_str(s, &toks[aj_obj_get(s, toks, 0, "s")], buf, sizeof buf));
    TEST_ASSERT_FALSE(aj_get_str(s, &toks[aj_obj_get(s, toks, 0, "s")], buf, 2u)); /* no room */
}

static void test_json_writer(void)
{
    char buf[128];
    ajw_t w;
    ajw_init(&w, buf, sizeof buf);
    ajw_obj_begin(&w);
    ajw_key(&w, "a");
    ajw_e4(&w, -201250);
    ajw_key(&w, "b");
    ajw_arr_begin(&w);
    ajw_e4(&w, 0);
    ajw_e4(&w, 10001);
    ajw_i64(&w, INT64_MIN);
    ajw_arr_end(&w);
    ajw_key(&w, "s");
    ajw_str(&w, "q\"\\\n");
    ajw_obj_end(&w);
    TEST_ASSERT_TRUE(ajw_finish(&w) > 0u);
    TEST_ASSERT_EQUAL_STRING("{\"a\":-20.125,\"b\":[0,1.0001,-9223372036854775808],\"s\":\"q\\\"\\\\\\u000a\"}", buf);
    /* Overflow fails closed. */
    char tiny[8];
    ajw_init(&w, tiny, sizeof tiny);
    ajw_obj_begin(&w);
    ajw_key(&w, "abcdefgh");
    ajw_i64(&w, 1);
    ajw_obj_end(&w);
    TEST_ASSERT_EQUAL_size_t(0u, ajw_finish(&w));
    /* Unbalanced fails closed. */
    ajw_init(&w, buf, sizeof buf);
    ajw_obj_begin(&w);
    TEST_ASSERT_EQUAL_size_t(0u, ajw_finish(&w));
}

static void test_ids_and_topics(void)
{
    char buf[AB_TOPIC_MAX_LEN];
    char node[AB_ID_BUF_LEN];
    uint64_t uid;
    TEST_ASSERT_TRUE(ab_id_valid_cstr("gw-a1b2c3d4e5f6"));
    TEST_ASSERT_FALSE(ab_id_valid_cstr("-ab"));
    TEST_ASSERT_FALSE(ab_id_valid_cstr("ab"));
    TEST_ASSERT_FALSE(ab_id_valid_cstr("a/b+c"));
    TEST_ASSERT_FALSE(ab_id_valid_cstr("Gw-1"));
    TEST_ASSERT_FALSE(ab_id_valid_cstr("a23456789012345678901234567890123"));
    TEST_ASSERT_TRUE(ab_uid_from_node_id(NODE_A, 18u, &uid) && uid == UID_A);
    TEST_ASSERT_FALSE(ab_uid_from_node_id("n-1A2B3C4D5E6F7081", 18u, &uid));
    ab_node_id_from_uid(UID_B, node);
    TEST_ASSERT_EQUAL_STRING(NODE_B, node);
    TEST_ASSERT_TRUE(ab_topic_node(buf, sizeof buf, GW_ID, NODE_A, AB_TOPIC_CMD_ACK) > 0u);
    TEST_ASSERT_EQUAL_STRING("autobrew/v1/gw/" GW_ID "/node/" NODE_A "/cmd/ack", buf);
    TEST_ASSERT_EQUAL_size_t(0u, ab_topic_node(buf, sizeof buf, GW_ID, "x/#", AB_TOPIC_STATE));
    TEST_ASSERT_TRUE(ab_topic_uplink_allowed(buf, strlen(buf), GW_ID));
    ab_topic_status(buf, sizeof buf, GW_ID);
    TEST_ASSERT_TRUE(ab_topic_uplink_allowed(buf, strlen(buf), GW_ID));
    ab_topic_node(buf, sizeof buf, GW_ID, NODE_A, AB_TOPIC_CMD);
    TEST_ASSERT_FALSE(ab_topic_uplink_allowed(buf, strlen(buf), GW_ID)); /* never publish cmd */
    ab_topic_node(buf, sizeof buf, "gw-other00000001", NODE_A, AB_TOPIC_TELEMETRY);
    TEST_ASSERT_FALSE(ab_topic_uplink_allowed(buf, strlen(buf), GW_ID));
    ab_topic_node(buf, sizeof buf, GW_ID, NODE_A, AB_TOPIC_CMD);
    TEST_ASSERT_TRUE(ab_topic_parse_cmd(buf, strlen(buf), GW_ID, node));
    TEST_ASSERT_EQUAL_STRING(NODE_A, node);
}

static void test_backoff_grows_with_jitter_and_caps(void)
{
    ab_backoff_t b;
    ab_backoff_init(&b, 1000u, 60000u);
    for (unsigned i = 0; i < 12u; i++) {
        uint64_t d = 1000ull << i;
        if (d > 60000u) {
            d = 60000u;
        }
        /* Floor (rnd = 0) is exactly d/2; any jitter stays inside [d/2, d]. */
        ab_backoff_t probe = b;
        TEST_ASSERT_EQUAL_UINT32((uint32_t)(d / 2u), ab_backoff_next(&probe, 0u));
        for (uint32_t r = 1u; r < 4000000000u; r += 987654321u) {
            probe = b;
            const uint32_t x = ab_backoff_next(&probe, r);
            TEST_ASSERT_TRUE(x >= d / 2u && x <= d);
        }
        (void)ab_backoff_next(&b, 0u);
    }
    ab_backoff_reset(&b);
    TEST_ASSERT_TRUE(ab_backoff_next(&b, 7u) <= 1000u);
}

static void test_uuid_and_crc(void)
{
    uint8_t b[16];
    char s[37];
    TEST_ASSERT_TRUE(ab_uuid_parse(CMD_ID_1, 36u, b));
    ab_uuid_format(b, s);
    TEST_ASSERT_EQUAL_STRING(CMD_ID_1, s);
    TEST_ASSERT_TRUE(ab_uuid_is_v4_or_v7(CMD_ID_2, 36u));
    TEST_ASSERT_FALSE(ab_uuid_is_v4_or_v7("0F8FAD5B-D9CB-469F-A165-70867728950E", 36u));
    memset(b, 0xff, sizeof b);
    ab_uuid_v4_from_random(b);
    ab_uuid_format(b, s);
    TEST_ASSERT_TRUE(ab_uuid_is_v4_or_v7(s, 36u));
    TEST_ASSERT_EQUAL_HEX32(0xCBF43926u, ab_crc32(0u, "123456789", 9u)); /* standard check value */
}

static void test_timekeeping(void)
{
    tk_t tk;
    int64_t utc;
    tk_init(&tk, 5u);
    TEST_ASSERT_FALSE(tk_now(&tk, 1000, &utc));
    TEST_ASSERT_FALSE(tk_on_sync(&tk, 1000, 1000)); /* 1970 is not a sync */
    TEST_ASSERT_TRUE(tk_on_sync(&tk, 1000, NOW_MS));
    TEST_ASSERT_TRUE(tk_now(&tk, 3000, &utc) && utc == NOW_MS + 2000);
    TEST_ASSERT_TRUE(tk_to_utc(&tk, false, 500, 5u, &utc) && utc == NOW_MS - 500);
    TEST_ASSERT_FALSE(tk_to_utc(&tk, false, 500, 4u, &utc)); /* other boot */
    TEST_ASSERT_TRUE(tk_to_utc(&tk, true, NOW_MS, 1u, &utc) && utc == NOW_MS);
    TEST_ASSERT_FALSE(tk_to_utc(&tk, true, 12345, 1u, &utc));
}

void run_core_tests(void)
{
    RUN_TEST(test_json_accepts_valid_and_navigates);
    RUN_TEST(test_json_rejects_hostile_input);
    RUN_TEST(test_json_typed_getters);
    RUN_TEST(test_json_writer);
    RUN_TEST(test_ids_and_topics);
    RUN_TEST(test_backoff_grows_with_jitter_and_caps);
    RUN_TEST(test_uuid_and_crc);
    RUN_TEST(test_timekeeping);
}
