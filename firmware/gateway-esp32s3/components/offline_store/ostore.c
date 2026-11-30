/*
 * ostore.c - offline ring buffer core (format and invariants documented in ostore.h).
 */
#include "ostore.h"

#include <string.h>

#include "ab_util.h"

static void put_u16(uint8_t *p, uint16_t v)
{
    p[0] = (uint8_t)(v & 0xffu);
    p[1] = (uint8_t)(v >> 8);
}
static void put_u32(uint8_t *p, uint32_t v)
{
    for (unsigned i = 0u; i < 4u; i++) {
        p[i] = (uint8_t)((v >> (8u * i)) & 0xffu);
    }
}
static void put_u64(uint8_t *p, uint64_t v)
{
    for (unsigned i = 0u; i < 8u; i++) {
        p[i] = (uint8_t)((v >> (8u * i)) & 0xffu);
    }
}
static uint16_t get_u16(const uint8_t *p)
{
    return (uint16_t)(p[0] | (uint16_t)(p[1] << 8));
}
static uint32_t get_u32(const uint8_t *p)
{
    uint32_t v = 0u;
    for (unsigned i = 0u; i < 4u; i++) {
        v |= (uint32_t)p[i] << (8u * i);
    }
    return v;
}
static uint64_t get_u64(const uint8_t *p)
{
    uint64_t v = 0u;
    for (unsigned i = 0u; i < 8u; i++) {
        v |= (uint64_t)p[i] << (8u * i);
    }
    return v;
}

/** CRC over the header (minus the CRC field) and the full frame area. */
static uint32_t record_crc(const uint8_t raw[OS_RECORD_SIZE])
{
    uint32_t crc = ab_crc32(0u, raw, 20u);
    return ab_crc32(crc, raw + OS_HDR_LEN, OS_FRAME_MAX);
}

/** True if the 24 header bytes are all erased (0xFF): an unwritten slot. */
static bool header_erased(const uint8_t raw[OS_RECORD_SIZE])
{
    for (size_t i = 0u; i < OS_HDR_LEN; i++) {
        if (raw[i] != 0xffu) {
            return false;
        }
    }
    return true;
}

/** Decodes and verifies a raw slot. `expect_slot` is the slot index it was read from. */
static bool decode_raw(const ostore_t *st, const uint8_t raw[OS_RECORD_SIZE], uint32_t expect_slot, os_record_t *out)
{
    if (get_u16(raw) != OS_MAGIC || get_u32(raw + 20u) != record_crc(raw)) {
        return false;
    }
    out->flags = raw[2];
    out->frame_len = raw[3];
    out->seq = get_u32(raw + 4u);
    out->rx_ms = (int64_t)get_u64(raw + 8u);
    out->boot_id = get_u32(raw + 16u);
    if (out->frame_len == 0u || out->frame_len > OS_FRAME_MAX || out->seq % st->capacity != expect_slot) {
        return false;
    }
    memcpy(out->frame, raw + OS_HDR_LEN, OS_FRAME_MAX);
    return true;
}

static int read_slot(const ostore_t *st, uint32_t slot, uint8_t raw[OS_RECORD_SIZE])
{
    return st->fl.read(st->fl.ctx, slot * OS_RECORD_SIZE, raw, OS_RECORD_SIZE);
}

os_err_t ostore_open(ostore_t *st, const os_flash_t *fl, uint32_t persisted_tail, uint32_t persisted_dropped)
{
    uint8_t raw[OS_RECORD_SIZE];
    os_record_t rec;
    if (st == NULL || fl == NULL || fl->read == NULL || fl->write == NULL || fl->erase_sector == NULL ||
        fl->sectors < 2u || fl->sectors > (0xFFFFFFFFu / OS_SECTOR_SIZE)) {
        return OS_ERR_ARG;
    }
    memset(st, 0, sizeof *st);
    st->fl = *fl;
    st->capacity = fl->sectors * OS_RECS_PER_SECTOR;

    /* 1. Find the newest and oldest sectors from each sector's first record. */
    bool any = false;
    uint32_t newest_first = 0u, oldest_first = 0u, newest_sector = 0u;
    for (uint32_t s = 0u; s < fl->sectors; s++) {
        const uint32_t slot = s * OS_RECS_PER_SECTOR;
        if (read_slot(st, slot, raw) != 0) {
            return OS_ERR_IO;
        }
        if (!decode_raw(st, raw, slot, &rec)) {
            continue; /* erased, garbage or torn: not part of the ring */
        }
        if (!any || rec.seq > newest_first) {
            newest_first = rec.seq;
            newest_sector = s;
        }
        if (!any || rec.seq < oldest_first) {
            oldest_first = rec.seq;
        }
        any = true;
    }
    if (!any) {
        st->head = 0u;
        st->tail = 0u;
        st->dropped = persisted_dropped;
        return OS_OK;
    }

    /* 2. Head = first erased slot in the newest sector (a torn slot is skipped over). */
    st->head = newest_first + OS_RECS_PER_SECTOR;
    for (uint32_t i = 1u; i < OS_RECS_PER_SECTOR; i++) {
        if (read_slot(st, newest_sector * OS_RECS_PER_SECTOR + i, raw) != 0) {
            return OS_ERR_IO;
        }
        if (header_erased(raw)) {
            st->head = newest_first + i;
            break;
        }
    }

    /* 3. Tail = persisted tail clamped to what still physically exists. A persisted tail
     *    below the oldest record means records were overwritten after the last save: count
     *    them as dropped (the saved `dropped` did not include them). */
    st->dropped = persisted_dropped;
    if (persisted_tail > st->head) {
        st->tail = oldest_first; /* partition was erased/reflashed under us: keep what exists */
    } else if (persisted_tail < oldest_first) {
        st->dropped += oldest_first - persisted_tail;
        st->tail = oldest_first;
    } else {
        st->tail = persisted_tail;
    }
    return OS_OK;
}

os_err_t ostore_append(ostore_t *st, const os_record_t *rec, uint32_t *seq_out)
{
    uint8_t raw[OS_RECORD_SIZE];
    if (st == NULL || rec == NULL || rec->frame_len == 0u || rec->frame_len > OS_FRAME_MAX) {
        return OS_ERR_ARG;
    }
    const uint32_t slot = st->head % st->capacity;

    /* Erase ahead: entering a new sector. If the ring is full, this destroys the oldest 32
     * records; unsent ones among them are counted and tail moves past the erased sector. */
    if (slot % OS_RECS_PER_SECTOR == 0u) {
        if (st->head >= st->capacity) {
            const uint32_t lost_lo = st->head - st->capacity;
            const uint32_t lost_hi = lost_lo + OS_RECS_PER_SECTOR;
            if (st->tail < lost_hi) {
                const uint32_t from = st->tail > lost_lo ? st->tail : lost_lo;
                st->dropped += lost_hi - from;
                st->tail = lost_hi;
            }
        }
        if (st->fl.erase_sector(st->fl.ctx, slot / OS_RECS_PER_SECTOR) != 0) {
            return OS_ERR_IO;
        }
    }

    memset(raw, 0xff, sizeof raw);
    put_u16(raw, OS_MAGIC);
    raw[2] = rec->flags;
    raw[3] = rec->frame_len;
    put_u32(raw + 4u, st->head);
    put_u64(raw + 8u, (uint64_t)rec->rx_ms);
    put_u32(raw + 16u, rec->boot_id);
    memcpy(raw + OS_HDR_LEN, rec->frame, rec->frame_len);
    put_u32(raw + 20u, record_crc(raw));
    if (st->fl.write(st->fl.ctx, slot * OS_RECORD_SIZE, raw, sizeof raw) != 0) {
        /* The slot may be partially written: skip it (its CRC will fail) so we never
         * attempt to rewrite NOR flash in place. */
        st->head++;
        st->dropped++;
        return OS_ERR_IO;
    }
    if (seq_out != NULL) {
        *seq_out = st->head;
    }
    st->head++;
    return OS_OK;
}

os_err_t ostore_read(const ostore_t *st, uint32_t seq, os_record_t *out)
{
    uint8_t raw[OS_RECORD_SIZE];
    if (st == NULL || out == NULL || seq < st->tail || seq >= st->head) {
        return OS_ERR_ARG;
    }
    const uint32_t slot = seq % st->capacity;
    if (read_slot(st, slot, raw) != 0) {
        return OS_ERR_IO;
    }
    if (!decode_raw(st, raw, slot, out) || out->seq != seq) {
        return OS_ERR_CORRUPT;
    }
    return OS_OK;
}

void ostore_consume(ostore_t *st, uint32_t new_tail)
{
    if (new_tail > st->head) {
        new_tail = st->head;
    }
    if (new_tail > st->tail) {
        st->tail = new_tail;
    }
}
