/*
 * backfill.h - drains the offline store to `.../node/{nodeId}/backfill` after reconnect.
 *
 * Unit of work = a WINDOW: the contiguous seq range [start, end) from the store tail, split by
 * node into at most BF_MAX_BATCHES batches of <= 50 readings (shared MAX_BACKFILL_READINGS),
 * each with a stable batchId (UUIDv4, reused on retry so ingest can de-duplicate). Because the
 * store can only delete a contiguous prefix, the tail advances past the window only when
 * EVERY batch of the window has been PUBACKed with success (delete only after PUBACK).
 *
 * Failure handling:
 *  - disconnect while in flight: retry the same window later (not a rejection);
 *  - PUBACK with an MQTT 5 error reason code (>= 0x80): counted as a rejection; after
 *    BF_POISON_LIMIT rejections the window is QUARANTINED: deleted, its readings added to
 *    `dropped`, and draining continues - one bad batch can never block the whole backlog
 *    (team decision 2026-10-28);
 *  - unreadable / corrupt / untimeable records are skipped and reported in `dropped`.
 * `dropped` (readings lost since the previous successful batch) rides in the window's first
 * batch and is subtracted from the store only after that batch is acknowledged.
 *
 * Pure C (host-tested); the core task does the publishing and rate limiting.
 */
#ifndef BACKFILL_H
#define BACKFILL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "ostore.h"
#include "router.h"
#include "tk.h"

#ifdef __cplusplus
extern "C" {
#endif

#define BF_MAX_READINGS 50u
#define BF_MAX_BATCHES 4u
/** Records examined per window (bounds CPU and flash reads per planning step). */
#define BF_SCAN_LIMIT 256u
#define BF_POISON_LIMIT 3u
/** Worst-case batch JSON: 50 x ~1.15 KB readings + envelope; must stay <= 64 KiB. */
#define BF_JSON_MAX RT_MAX_WIRE_PAYLOAD

typedef struct {
    uint64_t uid;
    uint16_t count;
    int64_t ts[BF_MAX_READINGS]; /* reading ts, to keep them unique within the batch */
    uint8_t batch_id[16];
    int msg_id; /* MQTT message id while in flight, -1 otherwise */
    bool acked;
} bf_batch_t;

typedef struct {
    bool active;              /* a window is planned (possibly awaiting retry) */
    bool in_flight;           /* its batches are published, awaiting PUBACKs */
    uint32_t start, end;      /* [start, end) in store seq numbers */
    uint32_t skipped;         /* unusable records inside the window */
    uint32_t dropped_snapshot;/* store->dropped at plan time (reported in batch 0) */
    uint8_t rejects;
    uint8_t n;
    bf_batch_t b[BF_MAX_BATCHES];
} bf_window_t;

typedef enum {
    BF_PLAN_NONE = 0,  /* store empty (or the clock cannot convert anything yet) */
    BF_PLAN_READY,     /* window planned: publish batches 0..n-1 */
    BF_PLAN_CONSUMED,  /* window had only unusable records: consumed, counted as dropped */
} bf_plan_t;

typedef enum {
    BF_ACK_PENDING = 0, /* more PUBACKs outstanding (or msg_id not ours) */
    BF_ACK_COMPLETE,    /* window deleted from the store; caller persists tail/dropped */
    BF_ACK_RETRY,       /* rejected; retry the same window after a delay */
    BF_ACK_QUARANTINED, /* poison window deleted and counted as dropped */
} bf_ack_t;

void bf_init(bf_window_t *w);

/**
 * Plans the next window from the store tail (no-op if one is active). `rnd16` supplies 16
 * random bytes per batchId. Monotonic-stamped records of the current boot wait (NONE) until
 * the clock syncs; ones that can never be converted are skipped.
 */
bf_plan_t bf_plan(bf_window_t *w, ostore_t *st, const tk_t *tk, void (*rnd16)(uint8_t out[16]));

/** Builds the `Backfill` JSON of batch `i`. Returns its length or 0 on error. */
size_t bf_batch_json(const bf_window_t *w, unsigned i, const ostore_t *st, const tk_t *tk, const rt_ctx_t *rt,
                     char *buf, size_t cap);

/** Records the MQTT message id batch `i` was enqueued with. */
void bf_on_published(bf_window_t *w, unsigned i, int msg_id);

/** PUBACK for `msg_id` with MQTT 5 `reason_code` (0 = success). */
bf_ack_t bf_on_puback(bf_window_t *w, ostore_t *st, int msg_id, uint8_t reason_code);

/** A batch could not even be built/sent (e.g. oversize): treated like a broker rejection. */
bf_ack_t bf_on_send_failure(bf_window_t *w, ostore_t *st);

/** Connection lost: the in-flight window will be retried with the same batchIds. */
void bf_on_disconnect(bf_window_t *w);

#ifdef __cplusplus
}
#endif

#endif /* BACKFILL_H */
