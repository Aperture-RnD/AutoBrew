/*
 * gw_app.c - gateway core task: glues BLE central, router, MQTT link, offline store, backfill
 * and timekeeping together. Single-threaded by design: all routing and storage decisions happen
 * here, in event order, so there are no races between "is the node connected" and "write".
 *
 * Data paths:
 *   uplink   BLE notify -> router check (UID of verified link) -> if MQTT up and clock synced:
 *            publish QoS 1 (kept in a pending table until PUBACK) else -> flash ring buffer.
 *            On disconnect / outbox expiry, un-acked live readings go to flash too (never lost;
 *            duplicates are harmless because ingest writes TS# items conditionally).
 *   backfill after reconnect + sync: oldest-first windows, rate-limited, delete after PUBACK.
 *   downlink MQTT cmd -> rt_handle_command -> FORWARD (BLE write to the verified slot) |
 *            PAIR (gateway pairing window) | REJECT (gateway ack) | DROP.
 */
#include "gw_app.h"

#include <stdio.h>
#include <string.h>

#include "ab_util.h"
#include "backfill.h"
#include "ble_central.h"
#include "esp_app_desc.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_random.h"
#include "esp_task_wdt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mqtt_link.h"
#include "ostore_flash.h"
#include "router.h"
#include "sdkconfig.h"
#include "tk_platform.h"

static const char *TAG = "gw";

/* ---------------------------------- events ----------------------------------------- */

typedef enum {
    EV_BLE = 1,
    EV_MQ_CONN,
    EV_MQ_DISC,
    EV_MQ_PUBACK,
    EV_MQ_DELETED,
    EV_MQ_CMD,
    EV_TIME,
    EV_NET,
} ev_type_t;

typedef struct {
    uint8_t type;
    union {
        bc_event_t ble;
        struct {
            int msg_id;
            uint8_t reason;
        } ack;
        struct {
            uint16_t topic_len;
            uint16_t len;
            char topic[AB_TOPIC_MAX_LEN];
            char data[RT_MAX_CMD_JSON];
        } cmd;
        struct {
            int64_t mono, utc;
        } time;
        bool net_up;
    } u;
} gw_ev_t;

#define QUEUE_DEPTH 24
static EXT_RAM_BSS_ATTR uint8_t s_q_storage[QUEUE_DEPTH * sizeof(gw_ev_t)];
static StaticQueue_t s_q_buf;
static QueueHandle_t s_q;
static volatile uint32_t s_q_drops;

/** Enqueues without blocking (callers are other stacks' tasks). */
static void post(const gw_ev_t *ev)
{
    if (s_q == NULL || xQueueSend(s_q, ev, 0) != pdTRUE) {
        s_q_drops++;
    }
}

/* ---------------------------------- state ------------------------------------------ */

static rt_ctx_t s_rt;
static ostore_t s_store;
static tk_t s_tk;
static bf_window_t s_bf;
static int64_t s_next_bf_ms;
static int64_t s_next_status_ms;
static bool s_marked_valid;
static char s_fw[32];

static char s_status_topic[AB_TOPIC_MAX_LEN];
static char s_lwt_payload[RT_STATUS_JSON_MAX];
static char s_cmd_filter[AB_TOPIC_MAX_LEN];
static char s_json[RT_STATE_JSON_MAX];
static EXT_RAM_BSS_ATTR char s_bf_json[BF_JSON_MAX + 1u];

/** Live telemetry published but not yet PUBACKed (moved to flash if the link drops). */
#define LIVE_PENDING 16
static struct {
    bool used;
    int msg_id;
    os_record_t rec;
} s_live[LIVE_PENDING];

/**
 * Node commands written to BLE, waiting for the ATT write result, or waiting to be written
 * again because the node's command queue was full (router.h, "command write retry").
 */
#define FWD_PENDING 8
static struct {
    bool used;
    uint32_t cookie;
    uint8_t retries;        /* retries made so far (rt_write_result bounds it) */
    bool retry_pending;     /* true: no write in flight, write again at retry_mono_ms */
    int64_t retry_mono_ms;
    rt_cmd_t cmd; /* passkey field always empty here */
} s_fwd[FWD_PENDING];
static uint32_t s_next_cookie = 1u;

/** The single in-progress startPairing command (passkey removed). */
static struct {
    bool active;
    uint32_t cookie;
    rt_cmd_t cmd;
} s_pairing;

/* ---------------------------------- helpers ---------------------------------------- */

static void rnd16(uint8_t out[16])
{
    esp_fill_random(out, 16);
}

static bool utc_now(int64_t *utc)
{
    return tk_now(&s_tk, tk_mono_ms(), utc);
}

/** Publishes JSON to a node-scoped topic. Returns msg id or -1. */
static int publish_node(const char *node_id, ab_topic_kind_t kind, const char *json, size_t len)
{
    char topic[AB_TOPIC_MAX_LEN];
    if (ab_topic_node(topic, sizeof topic, s_rt.gateway_id, node_id, kind) == 0u) {
        return -1;
    }
    return mq_publish(topic, json, len, 1, false);
}

/** Appends a reading to flash, stamped UTC if known, else monotonic + boot ID. */
static void store_reading(const uint8_t *frame, uint8_t len, int64_t rx_mono_ms)
{
    os_record_t rec;
    memset(&rec, 0, sizeof rec);
    int64_t utc;
    if (tk_to_utc(&s_tk, false, rx_mono_ms, s_tk.boot_id, &utc)) {
        rec.flags = OS_FLAG_UTC;
        rec.rx_ms = utc;
    } else {
        rec.rx_ms = rx_mono_ms;
    }
    rec.boot_id = s_tk.boot_id;
    rec.frame_len = len;
    memcpy(rec.frame, frame, len);
    if (ostore_append(&s_store, &rec, NULL) != OS_OK) {
        ESP_LOGE(TAG, "offline store append failed");
    }
}

static void store_record(const os_record_t *rec)
{
    if (ostore_append(&s_store, rec, NULL) != OS_OK) {
        ESP_LOGE(TAG, "offline store append failed");
    }
}

/** Moves every un-acked live reading into flash (link lost). */
static void flush_live_to_store(void)
{
    for (int i = 0; i < LIVE_PENDING; i++) {
        if (s_live[i].used) {
            store_record(&s_live[i].rec);
            s_live[i].used = false;
        }
    }
}

static void publish_status(void)
{
    int64_t utc = -1;
    if (!utc_now(&utc)) {
        utc = -1;
    }
    const size_t n = rt_status_json(&s_rt, true, utc, s_fw, (int64_t)ostore_count(&s_store), s_json, sizeof s_json);
    if (n > 0u && mq_publish(s_status_topic, s_json, n, 1, true) < 0) {
        ESP_LOGW(TAG, "status publish failed");
    }
    s_next_status_ms = tk_mono_ms() + (int64_t)CONFIG_AB_STATUS_INTERVAL_S * 1000;
}

/** Publishes a gateway-origin ack (rejection, or the pairing result). */
static void gateway_ack(const rt_cmd_t *cmd, bool applied, uint8_t reason)
{
    int64_t utc;
    if (!utc_now(&utc)) {
        return; /* cannot timestamp: the cloud reports a timeout instead */
    }
    const size_t n = rt_gateway_ack_json(&s_rt, cmd, applied, reason, utc, s_json, sizeof s_json);
    if (n == 0u || publish_node(cmd->node_id, AB_TOPIC_CMD_ACK, s_json, n) < 0) {
        ESP_LOGW(TAG, "gateway ack not published");
    }
}

/* ---------------------------------- downlink --------------------------------------- */

/**
 * Executes the router's decision for one inbound command. This is the only place where a
 * cloud command can cause a BLE write, and it writes only to `cmd.slot` with `cmd.uid`, both
 * produced by rt_handle_command() from the verified link table (see router.h).
 */
static void handle_command(gw_ev_t *ev)
{
    static rt_cmd_t cmd;
    int64_t utc = 0;
    const bool synced = utc_now(&utc);
    rt_handle_command(&s_rt, ev->u.cmd.topic, ev->u.cmd.topic_len, ev->u.cmd.data, ev->u.cmd.len, synced, utc,
                      &cmd);
    /* The raw command (possibly containing a pairing passkey) is no longer needed. */
    ab_wipe(ev->u.cmd.data, sizeof ev->u.cmd.data);

    switch (cmd.action) {
    case RT_CMD_DROP:
        ESP_LOGW(TAG, "command dropped: %s", cmd.why);
        break;
    case RT_CMD_REJECT:
        ESP_LOGW(TAG, "command %s for %s rejected: %s", cmd.cmd_id, cmd.node_id, cmd.why);
        gateway_ack(&cmd, false, cmd.reason);
        break;
    case RT_CMD_FORWARD: {
        int f = -1;
        for (int i = 0; i < FWD_PENDING && f < 0; i++) {
            f = s_fwd[i].used ? -1 : i;
        }
        if (f < 0) {
            gateway_ack(&cmd, false, AB_REASON_BUSY);
            break;
        }
        const uint32_t cookie = s_next_cookie++;
        s_fwd[f].used = true;
        s_fwd[f].cookie = cookie;
        s_fwd[f].retries = 0u;
        s_fwd[f].retry_pending = false;
        s_fwd[f].cmd = cmd;
        /* ble_central re-checks that `slot` is still READY with exactly `uid` before writing. */
        if (bc_write_command(cmd.slot, cmd.uid, cmd.frame, cmd.frame_len, cookie) != ESP_OK) {
            s_fwd[f].used = false;
            gateway_ack(&cmd, false, AB_REASON_NODE_UNREACHABLE);
        } else {
            ESP_LOGI(TAG, "command %s -> %s (slot %d)", cmd.cmd_id, cmd.node_id, cmd.slot);
        }
        break;
    }
    case RT_CMD_PAIR: {
        /* Gateway-executed: never written to any node. Idempotent if already bonded + up. */
        if (bc_is_ready(cmd.uid)) {
            ab_wipe(cmd.passkey, sizeof cmd.passkey);
            gateway_ack(&cmd, true, AB_OK);
            break;
        }
        if (s_pairing.active) {
            ab_wipe(cmd.passkey, sizeof cmd.passkey);
            gateway_ack(&cmd, false, AB_REASON_BUSY);
            break;
        }
        int64_t window_ms = (int64_t)cmd.window_s * 1000;
        if (cmd.expires_at_ms - utc < window_ms) {
            window_ms = cmd.expires_at_ms - utc; /* never outlive the command's TTL */
        }
        const uint32_t cookie = s_next_cookie++;
        const esp_err_t err = bc_start_pairing(cmd.uid, cmd.passkey, (uint32_t)window_ms, cookie);
        ab_wipe(cmd.passkey, sizeof cmd.passkey); /* ble_central holds its own copy */
        if (err != ESP_OK) {
            gateway_ack(&cmd, false, err == ESP_ERR_INVALID_STATE ? AB_REASON_BUSY : AB_REASON_INTERNAL);
            break;
        }
        s_pairing.active = true;
        s_pairing.cookie = cookie;
        s_pairing.cmd = cmd;
        break;
    }
    default:
        break;
    }
    ab_wipe(&cmd, sizeof cmd);
}

/* ---------------------------------- uplink ----------------------------------------- */

static void handle_telemetry(const bc_event_t *b)
{
    struct ab_telemetry t;
    const rt_up_err_t e = rt_check_telemetry(&s_rt, b->slot, b->data, b->len, &t);
    if (e != RT_UP_OK || s_rt.links[b->slot].uid != b->uid) {
        ESP_LOGW(TAG, "telemetry on slot %d dropped (%d)", b->slot, (int)e);
        return;
    }
    int64_t rx;
    const bool have_time = tk_to_utc(&s_tk, false, b->rx_mono_ms, s_tk.boot_id, &rx);
    int slot = -1;
    for (int i = 0; i < LIVE_PENDING && slot < 0; i++) {
        slot = s_live[i].used ? -1 : i;
    }
    if (mq_connected() && have_time && slot >= 0) {
        rt_up_err_t je;
        const size_t n = rt_telemetry_json(&s_rt, s_rt.links[b->slot].node_id, &t, rx, s_json, sizeof s_json, &je);
        const int id = n > 0u ? publish_node(s_rt.links[b->slot].node_id, AB_TOPIC_TELEMETRY, s_json, n) : -1;
        if (id > 0) {
            os_record_t *r = &s_live[slot].rec;
            memset(r, 0, sizeof *r);
            r->flags = OS_FLAG_UTC;
            r->rx_ms = rx;
            r->boot_id = s_tk.boot_id;
            r->frame_len = b->len;
            memcpy(r->frame, b->data, b->len);
            s_live[slot].msg_id = id;
            s_live[slot].used = true;
            return;
        }
    }
    store_reading(b->data, b->len, b->rx_mono_ms); /* offline (or clock unsynced): buffer it */
}

static void handle_ble(const bc_event_t *b)
{
    int64_t utc;
    rt_up_err_t e;
    size_t n;
    switch (b->type) {
    case BC_EV_LINK_UP:
        if (!rt_link_up(&s_rt, b->slot, b->uid, &b->caps)) {
            ESP_LOGE(TAG, "router refused link on slot %d", b->slot);
            bc_disconnect(b->slot);
            break;
        }
        if (mq_connected()) {
            publish_status();
        }
        break;
    case BC_EV_LINK_DOWN:
        rt_link_down(&s_rt, b->slot);
        if (mq_connected()) {
            publish_status();
        }
        break;
    case BC_EV_FRAME:
        if (b->chr == BC_CHR_TELEMETRY) {
            handle_telemetry(b);
        } else if (mq_connected() && utc_now(&utc)) {
            if (b->chr == BC_CHR_STATE) {
                n = rt_state_json(&s_rt, b->slot, b->data, b->len, utc, s_json, sizeof s_json, &e);
                if (n > 0u) {
                    (void)publish_node(s_rt.links[b->slot].node_id, AB_TOPIC_STATE, s_json, n);
                } else {
                    ESP_LOGW(TAG, "state on slot %d dropped (%d)", b->slot, (int)e);
                }
            } else if (b->chr == BC_CHR_ACK) {
                n = rt_node_ack_json(&s_rt, b->slot, b->data, b->len, utc, s_json, sizeof s_json, &e);
                if (n > 0u) {
                    (void)publish_node(s_rt.links[b->slot].node_id, AB_TOPIC_CMD_ACK, s_json, n);
                } else {
                    ESP_LOGW(TAG, "ack on slot %d dropped (%d)", b->slot, (int)e);
                }
            }
        }
        break;
    case BC_EV_WRITE_DONE:
        for (int i = 0; i < FWD_PENDING; i++) {
            if (!s_fwd[i].used || s_fwd[i].retry_pending || s_fwd[i].cookie != b->cookie) {
                continue;
            }
            /* The pure-C router decides: done, retry later (node queue full, ATT 0x11), or
             * give up. Without a synced clock expiry can't be checked, so only success counts. */
            uint32_t delay_ms = 0u;
            uint8_t reason = AB_REASON_NODE_UNREACHABLE;
            rt_wr_action_t act = b->att_err == 0 ? RT_WR_DONE : RT_WR_FAIL;
            if (b->att_err != 0 && utc_now(&utc)) {
                act = rt_write_result(&s_fwd[i].cmd, b->att_err, &s_fwd[i].retries, utc, esp_random(), &delay_ms,
                                      &reason);
            }
            if (act == RT_WR_RETRY) {
                ESP_LOGW(TAG, "command %s: node queue full, retry %u in %lu ms", s_fwd[i].cmd.cmd_id,
                         (unsigned)s_fwd[i].retries, (unsigned long)delay_ms);
                s_fwd[i].retry_pending = true;
                s_fwd[i].retry_mono_ms = tk_mono_ms() + (int64_t)delay_ms;
                continue;
            }
            if (act == RT_WR_FAIL) {
                /* Not accepted by the node's GATT server: tell the user explicitly. */
                gateway_ack(&s_fwd[i].cmd, false, reason);
            }
            s_fwd[i].used = false;
        }
        break;
    case BC_EV_PAIR_DONE:
        if (s_pairing.active && s_pairing.cookie == b->cookie) {
            const bool ok = b->status == AB_OK;
            gateway_ack(&s_pairing.cmd, ok, ok ? AB_OK : (uint8_t)b->status);
            s_pairing.active = false;
        }
        break;
    default:
        break;
    }
}

/* ---------------------------------- backfill --------------------------------------- */

static void on_bf_result(bf_ack_t r)
{
    const int64_t now = tk_mono_ms();
    switch (r) {
    case BF_ACK_COMPLETE:
        (void)ostore_flash_persist(&s_store);
        s_next_bf_ms = now + CONFIG_AB_BACKFILL_INTERVAL_MS;
        break;
    case BF_ACK_RETRY:
        s_next_bf_ms = now + 5000 * (int64_t)s_bf.rejects;
        break;
    case BF_ACK_QUARANTINED:
        ESP_LOGE(TAG, "backfill window quarantined after %u rejections", BF_POISON_LIMIT);
        (void)ostore_flash_persist(&s_store);
        s_next_bf_ms = now + CONFIG_AB_BACKFILL_INTERVAL_MS;
        break;
    default:
        break;
    }
}

/** Publishes the next backfill window when connected, synced, idle and not rate-limited. */
/**
 * Writes again every node command whose retry time has come (its node answered "queue
 * full"). Routing is decided again from scratch for each retry: the link is looked up by
 * the command's verified UID (never by the old slot number, which may now belong to another
 * node after a reconnect), and ble_central re-checks that UID under its lock. If the node is
 * gone or the command has expired meanwhile, the cloud gets an explicit gateway ack.
 */
static void pump_command_retries(void)
{
    const int64_t mono = tk_mono_ms();
    for (int i = 0; i < FWD_PENDING; i++) {
        if (!s_fwd[i].used || !s_fwd[i].retry_pending || mono < s_fwd[i].retry_mono_ms) {
            continue;
        }
        s_fwd[i].retry_pending = false;
        rt_cmd_t *cmd = &s_fwd[i].cmd;
        int64_t utc;
        /* Shrink the on-air ttl to the remaining lifetime: the node has no wall clock. */
        if (!utc_now(&utc) || !rt_refresh_frame(cmd, utc)) {
            gateway_ack(cmd, false, AB_REASON_EXPIRED);
            s_fwd[i].used = false;
            continue;
        }
        const int slot = rt_find_slot(&s_rt, cmd->uid);
        const uint32_t cookie = s_next_cookie++;
        if (slot < 0 || bc_write_command(slot, cmd->uid, cmd->frame, cmd->frame_len, cookie) != ESP_OK) {
            gateway_ack(cmd, false, AB_REASON_NODE_UNREACHABLE);
            s_fwd[i].used = false;
            continue;
        }
        /* A fresh cookie, so a late result of an earlier attempt can't be mistaken for this one. */
        cmd->slot = slot;
        s_fwd[i].cookie = cookie;
        ESP_LOGI(TAG, "command %s -> %s (slot %d, retry %u)", cmd->cmd_id, cmd->node_id, slot,
                 (unsigned)s_fwd[i].retries);
    }
}

static void pump_backfill(void)
{
    if (!mq_connected() || !s_tk.synced || s_bf.in_flight || tk_mono_ms() < s_next_bf_ms ||
        mq_outbox_bytes() > 64 * 1024) {
        return;
    }
    const bf_plan_t p = bf_plan(&s_bf, &s_store, &s_tk, rnd16);
    if (p == BF_PLAN_CONSUMED) {
        (void)ostore_flash_persist(&s_store);
        return;
    }
    if (p != BF_PLAN_READY) {
        return;
    }
    for (unsigned i = 0; i < s_bf.n; i++) {
        const size_t n = bf_batch_json(&s_bf, i, &s_store, &s_tk, &s_rt, s_bf_json, sizeof s_bf_json);
        char node_id[AB_ID_BUF_LEN];
        ab_node_id_from_uid(s_bf.b[i].uid, node_id);
        const int id = n > 0u ? publish_node(node_id, AB_TOPIC_BACKFILL, s_bf_json, n) : -1;
        if (id <= 0) {
            if (!mq_connected()) {
                bf_on_disconnect(&s_bf);
            } else {
                on_bf_result(bf_on_send_failure(&s_bf, &s_store)); /* oversize / build failure */
            }
            return;
        }
        bf_on_published(&s_bf, i, id);
    }
    ESP_LOGI(TAG, "backfill window %lu..%lu published (%u batches)", (unsigned long)s_bf.start,
             (unsigned long)s_bf.end, s_bf.n);
}

/* ---------------------------------- core task -------------------------------------- */

static void handle_event(gw_ev_t *ev)
{
    switch (ev->type) {
    case EV_BLE:
        handle_ble(&ev->u.ble);
        break;
    case EV_MQ_CONN:
        publish_status();
        for (int i = 0; i < RT_MAX_LINKS; i++) {
            if (s_rt.links[i].ready) {
                (void)bc_refresh_state(i); /* the cloud's LATEST control state after an outage */
            }
        }
        if (!s_marked_valid) {
            /* First successful cloud session proves this image works: cancel OTA rollback. */
            (void)esp_ota_mark_app_valid_cancel_rollback();
            s_marked_valid = true;
        }
        break;
    case EV_MQ_DISC:
        bf_on_disconnect(&s_bf);
        flush_live_to_store();
        break;
    case EV_MQ_PUBACK:
    case EV_MQ_DELETED: {
        const bool deleted = ev->type == EV_MQ_DELETED;
        for (int i = 0; i < LIVE_PENDING; i++) {
            if (s_live[i].used && s_live[i].msg_id == ev->u.ack.msg_id) {
                if (deleted) {
                    store_record(&s_live[i].rec); /* expired un-acked: keep it for backfill */
                }
                s_live[i].used = false;
                return;
            }
        }
        on_bf_result(deleted ? bf_on_send_failure(&s_bf, &s_store)
                             : bf_on_puback(&s_bf, &s_store, ev->u.ack.msg_id, ev->u.ack.reason));
        break;
    }
    case EV_MQ_CMD:
        handle_command(ev);
        break;
    case EV_TIME:
        if (tk_on_sync(&s_tk, ev->u.time.mono, ev->u.time.utc)) {
            ESP_LOGI(TAG, "clock synced");
        }
        break;
    case EV_NET:
        mq_network_up(ev->u.net_up);
        break;
    default:
        break;
    }
}

static void core_task(void *arg)
{
    (void)arg;
    static gw_ev_t ev;
    ESP_ERROR_CHECK(esp_task_wdt_add(NULL));
    for (;;) {
        if (xQueueReceive(s_q, &ev, pdMS_TO_TICKS(100)) == pdTRUE) {
            handle_event(&ev);
        }
        ESP_ERROR_CHECK(esp_task_wdt_reset());
        pump_command_retries();
        pump_backfill();
        if (mq_connected() && tk_mono_ms() >= s_next_status_ms) {
            publish_status();
        }
        if (s_q_drops != 0u) {
            ESP_LOGW(TAG, "%lu events dropped (queue full)", (unsigned long)s_q_drops);
            s_q_drops = 0u;
        }
    }
}

/* ---------------------------------- callbacks (other tasks) ------------------------ */

/*
 * Callers run in other stacks' tasks (NimBLE host, esp_timer, lwIP, event loop) with small
 * stacks, and a gw_ev_t is ~1.3 KB. Events are therefore assembled in ONE static buffer
 * guarded by a mutex, copied into the queue, then the buffer is wiped.
 */
static SemaphoreHandle_t s_post_mtx;
static StaticSemaphore_t s_post_mtx_buf;
static gw_ev_t s_post_ev;

static gw_ev_t *post_begin(ev_type_t type)
{
    (void)xSemaphoreTake(s_post_mtx, portMAX_DELAY);
    s_post_ev.type = (uint8_t)type;
    return &s_post_ev;
}

static void post_end(void)
{
    post(&s_post_ev);
    ab_wipe(&s_post_ev, sizeof s_post_ev);
    (void)xSemaphoreGive(s_post_mtx);
}

static void on_ble(const bc_event_t *b)
{
    gw_ev_t *ev = post_begin(EV_BLE);
    ev->u.ble = *b;
    post_end();
}

static void on_mqtt(const mq_event_t *m)
{
    static gw_ev_t ev; /* MQTT task only (single caller); too big for its stack */
    memset(&ev, 0, sizeof ev);
    switch (m->type) {
    case MQ_EV_CONNECTED:
        ev.type = EV_MQ_CONN;
        break;
    case MQ_EV_DISCONNECTED:
        ev.type = EV_MQ_DISC;
        break;
    case MQ_EV_PUBACK:
    case MQ_EV_DELETED:
        ev.type = m->type == MQ_EV_PUBACK ? EV_MQ_PUBACK : EV_MQ_DELETED;
        ev.u.ack.msg_id = m->msg_id;
        ev.u.ack.reason = m->reason;
        break;
    case MQ_EV_COMMAND:
        if (m->topic_len >= sizeof ev.u.cmd.topic || m->data_len > sizeof ev.u.cmd.data) {
            ESP_LOGW(TAG, "inbound message too large; dropped");
            return;
        }
        ev.type = EV_MQ_CMD;
        memcpy(ev.u.cmd.topic, m->topic, m->topic_len);
        ev.u.cmd.topic_len = (uint16_t)m->topic_len;
        memcpy(ev.u.cmd.data, m->data, m->data_len);
        ev.u.cmd.len = (uint16_t)m->data_len;
        break;
    default:
        return;
    }
    post(&ev);
    ab_wipe(&ev, sizeof ev); /* may have held a pairing passkey */
}

static void on_time(int64_t mono, int64_t utc)
{
    gw_ev_t *ev = post_begin(EV_TIME);
    ev->u.time.mono = mono;
    ev->u.time.utc = utc;
    post_end();
}

void gw_app_net_changed(bool up)
{
    gw_ev_t *ev = post_begin(EV_NET);
    ev->u.net_up = up;
    post_end();
}

/* ---------------------------------- startup ---------------------------------------- */

esp_err_t gw_app_init_storage(void)
{
    s_post_mtx = xSemaphoreCreateMutexStatic(&s_post_mtx_buf);
    s_q = xQueueCreateStatic(QUEUE_DEPTH, sizeof(gw_ev_t), s_q_storage, &s_q_buf);
    if (s_q == NULL || s_post_mtx == NULL) {
        return ESP_FAIL;
    }
    esp_err_t err = tk_platform_init(&s_tk);
    if (err != ESP_OK) {
        return err;
    }
    bf_init(&s_bf);
    return ostore_flash_open(&s_store);
}

esp_err_t gw_app_start(const gw_config_t *cfg)
{
    if (!rt_init(&s_rt, cfg->gateway_id)) {
        return ESP_ERR_INVALID_ARG;
    }
    const esp_app_desc_t *app = esp_app_get_description();
    snprintf(s_fw, sizeof s_fw, "%s", app->version);
    if (ab_topic_status(s_status_topic, sizeof s_status_topic, cfg->gateway_id) == 0u ||
        rt_status_json(&s_rt, false, -1, NULL, -1, s_lwt_payload, sizeof s_lwt_payload) == 0u) {
        return ESP_ERR_INVALID_ARG;
    }
    const int n = snprintf(s_cmd_filter, sizeof s_cmd_filter, "autobrew/v1/gw/%s/node/+/cmd", cfg->gateway_id);
    if (n <= 0 || (size_t)n >= sizeof s_cmd_filter) {
        return ESP_ERR_INVALID_SIZE;
    }
    const mq_config_t mc = {
        .uri = cfg->mqtt_uri,
        .gateway_id = cfg->gateway_id,
        .client_cert = cfg->client_cert,
        .client_key = cfg->client_key,
        .ca_cert = cfg->ca_cert,
        .lwt_topic = s_status_topic,
        .lwt_payload = s_lwt_payload,
        .cmd_filter = s_cmd_filter,
        .on_event = on_mqtt,
    };
    esp_err_t err = mq_init(&mc);
    if (err != ESP_OK) {
        return err;
    }
    if ((err = tk_sntp_start(on_time)) != ESP_OK) {
        return err;
    }
    if (xTaskCreatePinnedToCore(core_task, "gw_core", 8192, NULL, 5, NULL, tskNO_AFFINITY) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    return bc_start(on_ble);
}
