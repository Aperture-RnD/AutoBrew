/*
 * test_backfill.c - backfill windows: per-node batching (<= 50), ordering, delete only after
 * every PUBACK, retry with the same batchId, poison-batch quarantine, `dropped` reporting,
 * and monotonic-time correction after SNTP sync.
 */
#include "fixtures.h"
#include "unity.h"

#include "ab_json.h"
#include "ab_util.h"
#include "backfill.h"

#define SECTORS 64u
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

static uint8_t rnd_counter;
static void rnd16(uint8_t out[16])
{
    for (int i = 0; i < 16; i++) {
        out[i] = (uint8_t)(rnd_counter + i);
    }
    rnd_counter = (uint8_t)(rnd_counter + 16u);
}

static ostore_t st;
static tk_t tk;
static rt_ctx_t rt;
static bf_window_t w;
static char json[BF_JSON_MAX + 1u];

static void setup(void)
{
    memset(flash, 0xff, sizeof flash);
    TEST_ASSERT_EQUAL(OS_OK, ostore_open(&st, &FL, 0u, 0u));
    tk_init(&tk, 7u);
    tk_on_sync(&tk, 1000, NOW_MS);
    fx_router_ab(&rt);
    bf_init(&w);
}

/** Stores one reading for `uid` received at UTC `rx` (or monotonic if !utc). */
static void store(uint64_t uid, uint32_t seq, int64_t rx, bool utc, uint32_t boot)
{
    os_record_t r;
    memset(&r, 0, sizeof r);
    r.flags = utc ? OS_FLAG_UTC : 0u;
    r.rx_ms = rx;
    r.boot_id = boot;
    r.frame_len = (uint8_t)fx_telemetry(uid, seq, 180000 + (int32_t)seq, 0u, r.frame, sizeof r.frame);
    TEST_ASSERT_EQUAL(OS_OK, ostore_append(&st, &r, NULL));
}

/** Parses the batch JSON and returns its readings count; checks node and batchId format. */
static int readings_in(size_t n, const char *node)
{
    static aj_tok_t toks[4096];
    TEST_ASSERT_TRUE(n > 0u);
    const int nt = aj_parse(json, n, toks, 4096u);
    TEST_ASSERT_TRUE(nt > 0);
    const int ni = aj_obj_get(json, toks, 0, "nodeId");
    TEST_ASSERT_TRUE(aj_str_eq(json, &toks[ni], node));
    const int bi = aj_obj_get(json, toks, 0, "batchId");
    TEST_ASSERT_TRUE(ab_uuid_is_v4_or_v7(json + toks[bi].start, 36u));
    const int ri = aj_obj_get(json, toks, 0, "readings");
    return toks[ri].size;
}

static int64_t dropped_in(size_t n)
{
    static aj_tok_t toks[4096];
    int64_t d = -1;
    aj_parse(json, n, toks, 4096u);
    aj_get_i64(json, &toks[aj_obj_get(json, toks, 0, "dropped")], 0, 0xFFFFFFFFLL, &d);
    return d;
}

static void test_interleaved_nodes_split_into_per_node_batches(void)
{
    setup();
    for (uint32_t i = 0; i < 30u; i++) {
        store(UID_A, i, NOW_MS + i * 60000, true, 1u);
        store(UID_B, i, NOW_MS + i * 60000 + 5, true, 1u);
    }
    TEST_ASSERT_EQUAL(BF_PLAN_READY, bf_plan(&w, &st, &tk, rnd16));
    TEST_ASSERT_EQUAL_UINT8(2u, w.n);
    TEST_ASSERT_EQUAL_UINT32(60u, w.end - w.start);
    size_t n = bf_batch_json(&w, 0u, &st, &tk, &rt, json, sizeof json);
    TEST_ASSERT_EQUAL(30, readings_in(n, NODE_A));
    /* Oldest first: first reading of batch A is the first stored. */
    TEST_ASSERT_NOT_NULL(strstr(json, "\"readings\":[{\"seq\":0,\"ts\":1795000000000,\"rxTs\":1795000000000"));
    n = bf_batch_json(&w, 1u, &st, &tk, &rt, json, sizeof json);
    TEST_ASSERT_EQUAL(30, readings_in(n, NODE_B));

    /* Delete only after BOTH batches are acknowledged. */
    bf_on_published(&w, 0u, 11);
    bf_on_published(&w, 1u, 12);
    TEST_ASSERT_EQUAL(BF_ACK_PENDING, bf_on_puback(&w, &st, 11, 0u));
    TEST_ASSERT_EQUAL_UINT32(60u, ostore_count(&st));
    TEST_ASSERT_EQUAL(BF_ACK_PENDING, bf_on_puback(&w, &st, 99, 0u)); /* not ours */
    TEST_ASSERT_EQUAL(BF_ACK_COMPLETE, bf_on_puback(&w, &st, 12, 0u));
    TEST_ASSERT_EQUAL_UINT32(0u, ostore_count(&st));
    TEST_ASSERT_EQUAL(BF_PLAN_NONE, bf_plan(&w, &st, &tk, rnd16));
}

static void test_batches_cap_at_50_readings(void)
{
    setup();
    for (uint32_t i = 0; i < 120u; i++) {
        store(UID_A, i, NOW_MS + i * 5000, true, 1u);
    }
    uint32_t total = 0u;
    int windows = 0;
    while (bf_plan(&w, &st, &tk, rnd16) == BF_PLAN_READY) {
        TEST_ASSERT_EQUAL_UINT8(1u, w.n);
        const size_t n = bf_batch_json(&w, 0u, &st, &tk, &rt, json, sizeof json);
        const int r = readings_in(n, NODE_A);
        TEST_ASSERT_TRUE(r <= 50);
        TEST_ASSERT_TRUE(n <= BF_JSON_MAX);
        total += (uint32_t)r;
        bf_on_published(&w, 0u, 100 + windows);
        TEST_ASSERT_EQUAL(BF_ACK_COMPLETE, bf_on_puback(&w, &st, 100 + windows, 0u));
        windows++;
    }
    TEST_ASSERT_EQUAL_UINT32(120u, total);
    TEST_ASSERT_EQUAL(3, windows); /* 50 + 50 + 20 */
}

static void test_disconnect_retries_same_batch_id(void)
{
    setup();
    store(UID_A, 1u, NOW_MS, true, 1u);
    TEST_ASSERT_EQUAL(BF_PLAN_READY, bf_plan(&w, &st, &tk, rnd16));
    uint8_t id[16];
    memcpy(id, w.b[0].batch_id, 16u);
    bf_on_published(&w, 0u, 5);
    bf_on_disconnect(&w);
    TEST_ASSERT_EQUAL_UINT32(1u, ostore_count(&st)); /* nothing deleted */
    TEST_ASSERT_EQUAL(BF_PLAN_READY, bf_plan(&w, &st, &tk, rnd16));
    TEST_ASSERT_EQUAL_MEMORY(id, w.b[0].batch_id, 16u);
    TEST_ASSERT_EQUAL(BF_ACK_PENDING, bf_on_puback(&w, &st, 5, 0u)); /* stale msg id ignored */
    bf_on_published(&w, 0u, 6);
    TEST_ASSERT_EQUAL(BF_ACK_COMPLETE, bf_on_puback(&w, &st, 6, 0u));
}

static void test_poison_batch_is_quarantined_and_counted(void)
{
    setup();
    for (uint32_t i = 0; i < 10u; i++) {
        store(UID_A, i, NOW_MS + i * 1000, true, 1u);
    }
    for (unsigned attempt = 0; attempt < BF_POISON_LIMIT; attempt++) {
        TEST_ASSERT_EQUAL(BF_PLAN_READY, bf_plan(&w, &st, &tk, rnd16));
        bf_on_published(&w, 0u, 40 + (int)attempt);
        const bf_ack_t r = bf_on_puback(&w, &st, 40 + (int)attempt, 0x87u); /* not authorized */
        TEST_ASSERT_EQUAL(attempt + 1u < BF_POISON_LIMIT ? BF_ACK_RETRY : BF_ACK_QUARANTINED, r);
    }
    TEST_ASSERT_EQUAL_UINT32(0u, ostore_count(&st));
    TEST_ASSERT_EQUAL_UINT32(10u, st.dropped);
    /* The next batch reports the loss honestly, and only after its ack is it cleared. */
    store(UID_B, 1u, NOW_MS + 99000, true, 1u);
    TEST_ASSERT_EQUAL(BF_PLAN_READY, bf_plan(&w, &st, &tk, rnd16));
    const size_t n = bf_batch_json(&w, 0u, &st, &tk, &rt, json, sizeof json);
    TEST_ASSERT_EQUAL(10, dropped_in(n));
    bf_on_published(&w, 0u, 77);
    TEST_ASSERT_EQUAL(BF_ACK_COMPLETE, bf_on_puback(&w, &st, 77, 0u));
    TEST_ASSERT_EQUAL_UINT32(0u, st.dropped);
}

static void test_monotonic_records_wait_for_sync_then_convert(void)
{
    memset(flash, 0xff, sizeof flash);
    ostore_open(&st, &FL, 0u, 0u);
    fx_router_ab(&rt);
    bf_init(&w);
    tk_init(&tk, 9u); /* not synced */
    store(UID_A, 1u, 5000, false, 9u);   /* this boot, 5 s after boot */
    store(UID_A, 2u, 7000, false, 3u);   /* an earlier boot that never synced */
    TEST_ASSERT_EQUAL(BF_PLAN_NONE, bf_plan(&w, &st, &tk, rnd16));
    TEST_ASSERT_EQUAL_UINT32(2u, ostore_count(&st));
    TEST_ASSERT_TRUE(tk_on_sync(&tk, 10000, NOW_MS)); /* at mono 10 s, UTC = NOW */
    TEST_ASSERT_EQUAL(BF_PLAN_READY, bf_plan(&w, &st, &tk, rnd16));
    TEST_ASSERT_EQUAL_UINT32(1u, w.skipped); /* the earlier boot's record */
    const size_t n = bf_batch_json(&w, 0u, &st, &tk, &rt, json, sizeof json);
    TEST_ASSERT_EQUAL(1, readings_in(n, NODE_A));
    TEST_ASSERT_NOT_NULL(strstr(json, "\"ts\":1794999995000")); /* NOW - 5 s */
    TEST_ASSERT_EQUAL(1, dropped_in(n));
    bf_on_published(&w, 0u, 1);
    TEST_ASSERT_EQUAL(BF_ACK_COMPLETE, bf_on_puback(&w, &st, 1, 0u));
    TEST_ASSERT_EQUAL_UINT32(0u, st.dropped);
}

static void test_duplicate_ts_split_across_windows(void)
{
    setup();
    store(UID_A, 1u, NOW_MS, true, 1u);
    store(UID_A, 2u, NOW_MS, true, 1u); /* same ts (e.g. re-stored after a lost PUBACK) */
    TEST_ASSERT_EQUAL(BF_PLAN_READY, bf_plan(&w, &st, &tk, rnd16));
    TEST_ASSERT_EQUAL_UINT16(1u, w.b[0].count);
    bf_on_published(&w, 0u, 1);
    TEST_ASSERT_EQUAL(BF_ACK_COMPLETE, bf_on_puback(&w, &st, 1, 0u));
    TEST_ASSERT_EQUAL(BF_PLAN_READY, bf_plan(&w, &st, &tk, rnd16));
    TEST_ASSERT_EQUAL_UINT16(1u, w.b[0].count);
}

void run_backfill_tests(void)
{
    RUN_TEST(test_interleaved_nodes_split_into_per_node_batches);
    RUN_TEST(test_batches_cap_at_50_readings);
    RUN_TEST(test_disconnect_retries_same_batch_id);
    RUN_TEST(test_poison_batch_is_quarantined_and_counted);
    RUN_TEST(test_monotonic_records_wait_for_sync_then_convert);
    RUN_TEST(test_duplicate_ts_split_across_windows);
}
