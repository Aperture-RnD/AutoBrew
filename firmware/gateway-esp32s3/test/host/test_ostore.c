/*
 * test_ostore.c - flash ring buffer: ordering, wraparound, overflow accounting, recovery
 * after reboot and after a torn write. The RAM flash enforces NOR semantics (writes can
 * only clear bits; erase sets 0xFF) and counts erases per sector (wear).
 */
#include "fixtures.h"
#include "unity.h"

#include "ostore.h"

#define SECTORS 4u
static uint8_t flash[SECTORS * OS_SECTOR_SIZE];
static unsigned erases[SECTORS];
static int fail_next_write; /* simulate power loss: write only half the record */

static int ram_read(void *ctx, uint32_t off, void *buf, size_t len)
{
    (void)ctx;
    if (off + len > sizeof flash) {
        return -1;
    }
    memcpy(buf, flash + off, len);
    return 0;
}

static int ram_write(void *ctx, uint32_t off, const void *buf, size_t len)
{
    (void)ctx;
    const uint8_t *p = buf;
    if (off + len > sizeof flash) {
        return -1;
    }
    if (fail_next_write) {
        len /= 2u;
        fail_next_write = 0;
        for (size_t i = 0; i < len; i++) {
            flash[off + i] &= p[i];
        }
        return -1;
    }
    for (size_t i = 0; i < len; i++) {
        flash[off + i] &= p[i]; /* NOR: 1 -> 0 only */
    }
    return 0;
}

static int ram_erase(void *ctx, uint32_t sector)
{
    (void)ctx;
    if (sector >= SECTORS) {
        return -1;
    }
    memset(flash + sector * OS_SECTOR_SIZE, 0xff, OS_SECTOR_SIZE);
    erases[sector]++;
    return 0;
}

static const os_flash_t FL = { ram_read, ram_write, ram_erase, NULL, SECTORS };

static void wipe_flash(void)
{
    memset(flash, 0xff, sizeof flash);
    memset(erases, 0, sizeof erases);
    fail_next_write = 0;
}

/** Appends a record whose frame encodes `value` as its telemetry seq. */
static void append_n(ostore_t *st, uint32_t first_value, uint32_t n)
{
    for (uint32_t i = 0; i < n; i++) {
        os_record_t r;
        memset(&r, 0, sizeof r);
        r.flags = OS_FLAG_UTC;
        r.rx_ms = NOW_MS + (int64_t)(first_value + i) * 1000;
        r.boot_id = 1u;
        r.frame_len = (uint8_t)fx_telemetry(UID_A, first_value + i, 200000, 0u, r.frame, sizeof r.frame);
        TEST_ASSERT_EQUAL(OS_OK, ostore_append(st, &r, NULL));
    }
}

static uint32_t value_at(const ostore_t *st, uint32_t seq)
{
    os_record_t r;
    struct ab_telemetry t;
    TEST_ASSERT_EQUAL(OS_OK, ostore_read(st, seq, &r));
    TEST_ASSERT_TRUE(ab_telemetry_decode(r.frame, r.frame_len, &t));
    return t.seq;
}

static void test_append_read_in_order(void)
{
    ostore_t st;
    wipe_flash();
    TEST_ASSERT_EQUAL(OS_OK, ostore_open(&st, &FL, 0u, 0u));
    TEST_ASSERT_EQUAL_UINT32(SECTORS * OS_RECS_PER_SECTOR, st.capacity);
    append_n(&st, 100u, 40u);
    TEST_ASSERT_EQUAL_UINT32(40u, ostore_count(&st));
    for (uint32_t s = 0; s < 40u; s++) {
        TEST_ASSERT_EQUAL_UINT32(100u + s, value_at(&st, s));
    }
    ostore_consume(&st, 10u);
    TEST_ASSERT_EQUAL_UINT32(30u, ostore_count(&st));
    os_record_t r;
    TEST_ASSERT_EQUAL(OS_ERR_ARG, ostore_read(&st, 9u, &r)); /* consumed */
}

static void test_wraparound_drops_oldest_sector_and_counts(void)
{
    ostore_t st;
    wipe_flash();
    TEST_ASSERT_EQUAL(OS_OK, ostore_open(&st, &FL, 0u, 0u));
    const uint32_t cap = st.capacity; /* 128 */
    append_n(&st, 0u, cap);           /* exactly full, nothing lost yet */
    TEST_ASSERT_EQUAL_UINT32(0u, st.dropped);
    TEST_ASSERT_EQUAL_UINT32(cap, ostore_count(&st));
    append_n(&st, cap, 1u); /* enters sector 0 again: its 32 oldest records are lost */
    TEST_ASSERT_EQUAL_UINT32(OS_RECS_PER_SECTOR, st.dropped);
    TEST_ASSERT_EQUAL_UINT32(OS_RECS_PER_SECTOR, st.tail);
    TEST_ASSERT_EQUAL_UINT32(cap - OS_RECS_PER_SECTOR + 1u, ostore_count(&st));
    /* Order still oldest-first across the wrap. */
    for (uint32_t s = st.tail; s < st.head; s++) {
        TEST_ASSERT_EQUAL_UINT32(s, value_at(&st, s));
    }
    /* If the lost records had already been sent, nothing is counted. */
    ostore_t st2;
    wipe_flash();
    ostore_open(&st2, &FL, 0u, 0u);
    append_n(&st2, 0u, cap);
    ostore_consume(&st2, 40u);
    append_n(&st2, cap, 1u);
    TEST_ASSERT_EQUAL_UINT32(0u, st2.dropped);
    TEST_ASSERT_EQUAL_UINT32(40u, st2.tail);
}

static void test_wear_is_even(void)
{
    ostore_t st;
    wipe_flash();
    ostore_open(&st, &FL, 0u, 0u);
    append_n(&st, 0u, st.capacity * 10u);
    for (unsigned s = 0; s < SECTORS; s++) {
        TEST_ASSERT_EQUAL_UINT(10u, erases[s]); /* one erase per sector per pass */
    }
}

static void test_reopen_recovers_head_and_tail(void)
{
    ostore_t st;
    wipe_flash();
    ostore_open(&st, &FL, 0u, 0u);
    append_n(&st, 0u, 70u);
    ostore_consume(&st, 25u);
    const uint32_t saved_tail = st.tail, saved_dropped = st.dropped;

    ostore_t re;
    TEST_ASSERT_EQUAL(OS_OK, ostore_open(&re, &FL, saved_tail, saved_dropped));
    TEST_ASSERT_EQUAL_UINT32(70u, re.head);
    TEST_ASSERT_EQUAL_UINT32(25u, re.tail);
    append_n(&re, 70u, 5u);
    TEST_ASSERT_EQUAL_UINT32(74u, value_at(&re, 74u));

    /* After wrapping, reopen finds the newest sector by sequence number. */
    append_n(&re, 75u, 200u);
    ostore_t re2;
    TEST_ASSERT_EQUAL(OS_OK, ostore_open(&re2, &FL, re.tail, re.dropped));
    TEST_ASSERT_EQUAL_UINT32(re.head, re2.head);
    TEST_ASSERT_EQUAL_UINT32(re.tail, re2.tail);
    TEST_ASSERT_EQUAL_UINT32(re.dropped, re2.dropped);

    /* A stale persisted tail (overwrites happened after the last save) is counted. */
    ostore_t re3;
    TEST_ASSERT_EQUAL(OS_OK, ostore_open(&re3, &FL, 25u, 0u));
    TEST_ASSERT_EQUAL_UINT32(re.tail, re3.tail);
    TEST_ASSERT_EQUAL_UINT32(re.tail - 25u, re3.dropped);
}

static void test_torn_write_is_skipped(void)
{
    ostore_t st;
    wipe_flash();
    ostore_open(&st, &FL, 0u, 0u);
    append_n(&st, 0u, 5u);
    fail_next_write = 1;
    os_record_t r;
    memset(&r, 0, sizeof r);
    r.frame_len = (uint8_t)fx_telemetry(UID_A, 5u, 1, 0u, r.frame, sizeof r.frame);
    TEST_ASSERT_EQUAL(OS_ERR_IO, ostore_append(&st, &r, NULL));
    TEST_ASSERT_EQUAL_UINT32(6u, st.head); /* slot 5 abandoned */
    append_n(&st, 6u, 2u);
    TEST_ASSERT_EQUAL(OS_ERR_CORRUPT, ostore_read(&st, 5u, &r));
    TEST_ASSERT_EQUAL_UINT32(7u, value_at(&st, 7u));

    /* Reboot: the torn slot does not hide the records after it. */
    ostore_t re;
    TEST_ASSERT_EQUAL(OS_OK, ostore_open(&re, &FL, 0u, 0u));
    TEST_ASSERT_EQUAL_UINT32(8u, re.head);
}

static void test_garbage_partition_starts_empty(void)
{
    ostore_t st;
    memset(flash, 0x5a, sizeof flash); /* never formatted */
    TEST_ASSERT_EQUAL(OS_OK, ostore_open(&st, &FL, 1234u, 0u));
    TEST_ASSERT_EQUAL_UINT32(0u, st.head);
    TEST_ASSERT_EQUAL_UINT32(0u, st.tail);
    append_n(&st, 0u, 3u); /* first write erases the sector first */
    TEST_ASSERT_EQUAL_UINT32(2u, value_at(&st, 2u));
}

void run_ostore_tests(void)
{
    RUN_TEST(test_append_read_in_order);
    RUN_TEST(test_wraparound_drops_oldest_sector_and_counts);
    RUN_TEST(test_wear_is_even);
    RUN_TEST(test_reopen_recovers_head_and_tail);
    RUN_TEST(test_torn_write_is_skipped);
    RUN_TEST(test_garbage_partition_starts_empty);
}
