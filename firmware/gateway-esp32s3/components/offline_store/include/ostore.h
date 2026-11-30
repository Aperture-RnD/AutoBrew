/*
 * ostore.h - offline telemetry ring buffer on raw NOR flash (pure C core).
 *
 * Layout: the partition is an array of fixed 128-byte record slots, 32 per 4 KiB sector.
 * Record N (a monotonically increasing u32 sequence number) lives in slot N % capacity, so a
 * record's location is implied by its sequence number and writes are strictly sequential.
 *
 *   off  size  field
 *    0    2    magic 0xAB51 (LE)          - also the format version
 *    2    1    flags (bit0 = rx_ms is UTC epoch; clear = monotonic ms of boot `boot_id`)
 *    3    1    frame_len (1..104)
 *    4    4    seq
 *    8    8    rx_ms (gateway receive time)
 *   16    4    boot_id
 *   20    4    crc32 over bytes [0,20) and [24,128)
 *   24  104    raw BLE telemetry frame (node UID inside), padded with 0xFF
 *
 * Wear: a sector is erased exactly once per pass around the ring, just before its first slot
 * is written ("erase ahead"). Records are never rewritten in place, which also keeps the
 * format compatible with flash encryption (no bit-clearing updates). Deletion after PUBACK
 * just advances `tail`; the caller persists tail + dropped (NVS) after each advance.
 * Overflow drops the OLDEST sector (32 records) and counts the unsent ones in `dropped`.
 * Power loss: a torn record fails its CRC and is skipped (counted as dropped when read).
 *
 * Sequence numbers do not wrap in practice: 2^32 records at 2 nodes x 5 s = 680 years.
 */
#ifndef OSTORE_H
#define OSTORE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "autobrew_protocol.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OS_SECTOR_SIZE 4096u
#define OS_RECORD_SIZE 128u
#define OS_RECS_PER_SECTOR (OS_SECTOR_SIZE / OS_RECORD_SIZE)
#define OS_HDR_LEN 24u
#define OS_FRAME_MAX (OS_RECORD_SIZE - OS_HDR_LEN)
#define OS_MAGIC 0xAB51u
#define OS_FLAG_UTC 0x01u

_Static_assert(OS_FRAME_MAX >= AB_TELEMETRY_MAX_LEN, "a full telemetry frame must fit one record");

/** Flash access, injected so the core runs against RAM in host tests. Return 0 on success. */
typedef struct {
    int (*read)(void *ctx, uint32_t off, void *buf, size_t len);
    int (*write)(void *ctx, uint32_t off, const void *buf, size_t len);
    int (*erase_sector)(void *ctx, uint32_t sector);
    void *ctx;
    uint32_t sectors; /* >= 2 */
} os_flash_t;

/** A record in host form. */
typedef struct {
    uint32_t seq;
    uint8_t flags;
    uint8_t frame_len;
    int64_t rx_ms;
    uint32_t boot_id;
    uint8_t frame[OS_FRAME_MAX];
} os_record_t;

/** Store state. head = next seq to write; [tail, head) = unsent records. */
typedef struct {
    os_flash_t fl;
    uint32_t capacity;
    uint32_t head;
    uint32_t tail;
    uint32_t dropped; /* lost/corrupt readings not yet reported in a backfill `dropped` field */
} ostore_t;

typedef enum {
    OS_OK = 0,
    OS_ERR_ARG = -1,
    OS_ERR_IO = -2,
    OS_ERR_CORRUPT = -3, /* slot unreadable / CRC mismatch / seq mismatch */
} os_err_t;

/**
 * Scans the flash and recovers head/tail. `persisted_tail` and `persisted_dropped` are the
 * values last saved by the caller (0/0 on first boot).
 */
os_err_t ostore_open(ostore_t *st, const os_flash_t *fl, uint32_t persisted_tail, uint32_t persisted_dropped);

/** Appends a record (rec->seq is assigned). May erase the oldest sector (counted as dropped). */
os_err_t ostore_append(ostore_t *st, const os_record_t *rec, uint32_t *seq_out);

/** Reads record `seq` (must be in [tail, head)) and verifies magic, CRC and sequence. */
os_err_t ostore_read(const ostore_t *st, uint32_t seq, os_record_t *out);

/** Advances tail to `new_tail` (clamped to [tail, head]): records before it are deleted. */
void ostore_consume(ostore_t *st, uint32_t new_tail);

/** Number of unsent records. */
static inline uint32_t ostore_count(const ostore_t *st)
{
    return st->head - st->tail;
}

#ifdef __cplusplus
}
#endif

#endif /* OSTORE_H */
