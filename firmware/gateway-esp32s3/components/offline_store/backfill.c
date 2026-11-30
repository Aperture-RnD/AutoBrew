/*
 * backfill.c - window planning, batch JSON and PUBACK bookkeeping (see backfill.h).
 */
#include "backfill.h"

#include <string.h>

#include "ab_json.h"
#include "ab_util.h"

void bf_init(bf_window_t *w)
{
    memset(w, 0, sizeof *w);
    for (unsigned i = 0u; i < BF_MAX_BATCHES; i++) {
        w->b[i].msg_id = -1;
    }
}

/** Reasons a stored record cannot be published. */
typedef enum { REC_OK = 0, REC_WAIT, REC_SKIP } rec_use_t;

/**
 * Loads record `seq` and turns it into a decoded reading + UTC receive time.
 * WAIT: stamped with this boot's monotonic clock and SNTP has not synced yet.
 */
static rec_use_t load_reading(const ostore_t *st, const tk_t *tk, uint32_t seq, struct ab_telemetry *t,
                              int64_t *rx_utc)
{
    os_record_t rec;
    if (ostore_read(st, seq, &rec) != OS_OK) {
        return REC_SKIP;
    }
    const bool is_utc = (rec.flags & OS_FLAG_UTC) != 0u;
    if (!is_utc && rec.boot_id == tk->boot_id && !tk->synced) {
        return REC_WAIT;
    }
    if (!tk_to_utc(tk, is_utc, rec.rx_ms, rec.boot_id, rx_utc)) {
        return REC_SKIP; /* earlier boot that never synced: cannot be placed in time */
    }
    if (!ab_telemetry_decode(rec.frame, rec.frame_len, t)) {
        return REC_SKIP;
    }
    if (*rx_utc - (int64_t)t->sample_age_ms < RT_MIN_EPOCH_MS) {
        return REC_SKIP;
    }
    return REC_OK;
}

static void reset_window(bf_window_t *w)
{
    bf_init(w);
}

bf_plan_t bf_plan(bf_window_t *w, ostore_t *st, const tk_t *tk, void (*rnd16)(uint8_t out[16]))
{
    if (w->active) {
        return BF_PLAN_READY;
    }
    reset_window(w);
    if (ostore_count(st) == 0u) {
        return BF_PLAN_NONE;
    }
    w->start = st->tail;
    w->end = st->tail;
    const uint32_t limit = st->head - st->tail > BF_SCAN_LIMIT ? st->tail + BF_SCAN_LIMIT : st->head;
    for (uint32_t seq = st->tail; seq < limit; seq++) {
        struct ab_telemetry t;
        int64_t rx;
        const rec_use_t use = load_reading(st, tk, seq, &t, &rx);
        if (use == REC_WAIT) {
            break; /* everything after it is newer: wait for the clock */
        }
        if (use == REC_SKIP) {
            w->skipped++;
            w->end = seq + 1u;
            continue;
        }
        const int64_t ts = rx - (int64_t)t.sample_age_ms;
        int bi = -1;
        for (unsigned i = 0u; i < w->n; i++) {
            if (w->b[i].uid == t.node_uid) {
                bi = (int)i;
            }
        }
        if (bi < 0) {
            if (w->n >= BF_MAX_BATCHES) {
                break; /* too many distinct nodes in one window: rest goes next time */
            }
            bi = (int)w->n++;
            w->b[bi].uid = t.node_uid;
            w->b[bi].count = 0u;
            w->b[bi].msg_id = -1;
            rnd16(w->b[bi].batch_id);
            ab_uuid_v4_from_random(w->b[bi].batch_id);
        }
        bf_batch_t *b = &w->b[bi];
        if (b->count >= BF_MAX_READINGS) {
            break;
        }
        bool dup = false;
        for (unsigned k = 0u; k < b->count; k++) {
            dup = dup || b->ts[k] == ts;
        }
        if (dup) {
            break; /* duplicate ts would collide on the TS# key: next window */
        }
        b->ts[b->count++] = ts;
        w->end = seq + 1u;
    }
    if (w->n == 0u) {
        if (w->skipped > 0u) {
            /* Only unusable records: delete them now and report them as dropped. */
            st->dropped += w->skipped;
            ostore_consume(st, w->end);
            reset_window(w);
            return BF_PLAN_CONSUMED;
        }
        reset_window(w);
        return BF_PLAN_NONE;
    }
    w->dropped_snapshot = st->dropped;
    w->active = true;
    return BF_PLAN_READY;
}

size_t bf_batch_json(const bf_window_t *w, unsigned i, const ostore_t *st, const tk_t *tk, const rt_ctx_t *rt,
                     char *buf, size_t cap)
{
    char node_id[AB_ID_BUF_LEN];
    char batch_id[37];
    if (cap > BF_JSON_MAX + 1u) {
        cap = BF_JSON_MAX + 1u; /* payload (excluding NUL) can never exceed the wire limit */
    }
    if (!w->active || i >= w->n) {
        return 0u;
    }
    const bf_batch_t *b = &w->b[i];
    ab_node_id_from_uid(b->uid, node_id);
    ab_uuid_format(b->batch_id, batch_id);

    ajw_t jw;
    ajw_init(&jw, buf, cap);
    ajw_obj_begin(&jw);
    ajw_key(&jw, "v");
    ajw_i64(&jw, 1);
    ajw_key(&jw, "gatewayId");
    ajw_str(&jw, rt->gateway_id);
    ajw_key(&jw, "nodeId");
    ajw_str(&jw, node_id);
    ajw_key(&jw, "batchId");
    ajw_str(&jw, batch_id);
    ajw_key(&jw, "dropped");
    /* Batch 0 carries the losses (store drops + skipped records in this window). */
    const uint64_t dropped = i == 0u ? (uint64_t)w->dropped_snapshot + w->skipped : 0u;
    ajw_i64(&jw, (int64_t)(dropped > 0xFFFFFFFFu ? 0xFFFFFFFFu : dropped));
    ajw_key(&jw, "readings");
    ajw_arr_begin(&jw);
    uint16_t written = 0u;
    for (uint32_t seq = w->start; seq < w->end && written < b->count; seq++) {
        struct ab_telemetry t;
        int64_t rx;
        if (load_reading(st, tk, seq, &t, &rx) != REC_OK || t.node_uid != b->uid) {
            continue;
        }
        /* Re-derive exactly the readings planned (flash content is immutable). */
        if (b->ts[written] != rx - (int64_t)t.sample_age_ms || !rt_reading_write(&jw, &t, rx)) {
            return 0u;
        }
        written++;
    }
    ajw_arr_end(&jw);
    ajw_obj_end(&jw);
    if (written != b->count) {
        return 0u;
    }
    return ajw_finish(&jw);
}

void bf_on_published(bf_window_t *w, unsigned i, int msg_id)
{
    if (i < w->n) {
        w->b[i].msg_id = msg_id;
        w->b[i].acked = false;
        w->in_flight = true;
    }
}

/** Deletes the window and counts its readings as dropped (poison quarantine). */
static void quarantine(bf_window_t *w, ostore_t *st)
{
    uint32_t readings = 0u;
    for (unsigned i = 0u; i < w->n; i++) {
        readings += w->b[i].count;
    }
    st->dropped += readings + w->skipped;
    ostore_consume(st, w->end);
    reset_window(w);
}

static bf_ack_t on_reject(bf_window_t *w, ostore_t *st)
{
    w->in_flight = false;
    for (unsigned i = 0u; i < w->n; i++) {
        w->b[i].msg_id = -1;
        w->b[i].acked = false;
    }
    if (++w->rejects >= BF_POISON_LIMIT) {
        quarantine(w, st);
        return BF_ACK_QUARANTINED;
    }
    return BF_ACK_RETRY;
}

bf_ack_t bf_on_puback(bf_window_t *w, ostore_t *st, int msg_id, uint8_t reason_code)
{
    if (!w->active || !w->in_flight || msg_id < 0) {
        return BF_ACK_PENDING;
    }
    int bi = -1;
    for (unsigned i = 0u; i < w->n; i++) {
        if (w->b[i].msg_id == msg_id) {
            bi = (int)i;
        }
    }
    if (bi < 0) {
        return BF_ACK_PENDING; /* not a backfill message */
    }
    if (reason_code >= 0x80u) {
        return on_reject(w, st); /* MQTT 5: 0x80+ = failure (e.g. 0x87 not authorized) */
    }
    w->b[bi].acked = true;
    w->b[bi].msg_id = -1;
    for (unsigned i = 0u; i < w->n; i++) {
        if (!w->b[i].acked) {
            return BF_ACK_PENDING;
        }
    }
    /* Every batch acknowledged: delete the window; the reported losses are now delivered. */
    st->dropped = st->dropped >= w->dropped_snapshot ? st->dropped - w->dropped_snapshot : 0u;
    ostore_consume(st, w->end);
    reset_window(w);
    return BF_ACK_COMPLETE;
}

bf_ack_t bf_on_send_failure(bf_window_t *w, ostore_t *st)
{
    if (!w->active) {
        return BF_ACK_PENDING;
    }
    return on_reject(w, st);
}

void bf_on_disconnect(bf_window_t *w)
{
    w->in_flight = false;
    for (unsigned i = 0u; i < w->n; i++) {
        w->b[i].msg_id = -1;
        w->b[i].acked = false;
    }
}
