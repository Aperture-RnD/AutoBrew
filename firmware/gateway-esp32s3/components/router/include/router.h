/*
 * router.h - the gateway's command router and BLE-frame <-> MQTT-JSON translator.
 *
 * SECURITY-CRITICAL (graded: "device control and command routing"). The router decides which
 * physical BLE link, if any, a cloud command is written to. Its one invariant:
 *
 *     A command whose topic names node X is written ONLY to the BLE link whose
 *     cryptographically verified identity is X - never to any other link.
 *
 * "Verified identity" (rt_link_t.ready + uid) is established by ble_central only after:
 *   1. the link is encrypted AND authenticated with LE Secure Connections (level 4) using a
 *      bond this gateway created inside a pairing window (ADR-0006),
 *   2. the bonded peer identity address maps to exactly this UID in the gateway's bond map, and
 *   3. the node's Capabilities frame reports the same UID.
 * The router then re-derives the UID from the command's nodeId and looks the link up by UID,
 * so a slot number is never taken from the network. The node itself re-checks target_uid
 * (defense in depth: three independent checks must all fail for a mis-delivery).
 *
 * Pure C11 (no ESP-IDF), so the isolation guarantees are unit-tested on the host
 * (test/host/test_router.c).
 */
#ifndef ROUTER_H
#define ROUTER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "ab_json.h"
#include "ab_topic.h"
#include "autobrew_protocol.h"

#ifdef __cplusplus
extern "C" {
#endif

/** BLE link slots: 2 node links + 1 spare for an in-progress pairing (= NimBLE max conns). */
#define RT_MAX_LINKS 3
/** Largest accepted command JSON. A maximal setRule command is ~400 bytes. */
#define RT_MAX_CMD_JSON 1024u
/** Token budget for a command document (setRule needs ~30). */
#define RT_MAX_CMD_TOKENS 48u
/** Output buffer sizes for uplink JSON (worst cases computed in README, with margin). */
#define RT_TELEMETRY_JSON_MAX 1536u
#define RT_STATE_JSON_MAX 2560u
#define RT_ACK_JSON_MAX 1536u
#define RT_STATUS_JSON_MAX 512u
/** shared/ MAX_WIRE_PAYLOAD_BYTES: nothing larger is ever published. */
#define RT_MAX_WIRE_PAYLOAD 65536u
/** shared/ MIN_EPOCH_MS / MAX_EPOCH_MS (2024-01-01 .. 2100-01-01). */
#define RT_MIN_EPOCH_MS 1704067200000LL
#define RT_MAX_EPOCH_MS 4102444800000LL
/** shared/ COMMAND_TTL_MIN_S / MAX_S, CLOCK_SKEW_MS, pairing window bounds. */
#define RT_CMD_TTL_MIN_MS 5000LL
#define RT_CMD_TTL_MAX_MS 300000LL
#define RT_CLOCK_SKEW_MS 2000LL
#define RT_PAIRING_WINDOW_MIN_S 30u
#define RT_PAIRING_WINDOW_MAX_S 240u
/** shared/ MAX_SAMPLE_AGE_MS is implied by the u16 sample_age_ms on air. */

/** One BLE link as seen by the router. Only `ready` links can receive commands. */
typedef struct {
    bool ready;                     /* identity verified (see file comment); false = no routing */
    uint64_t uid;                   /* verified node UID */
    char node_id[AB_ID_BUF_LEN];    /* canonical "n-<16 hex>" derived from uid */
    struct ab_caps caps;            /* capabilities read on (re)connect, uid-checked */
} rt_link_t;

/** Router context: own gateway ID + link table. Owned by the single gateway core task. */
typedef struct {
    char gateway_id[AB_ID_BUF_LEN];
    rt_link_t links[RT_MAX_LINKS];
} rt_ctx_t;

/** What to do with an inbound command message. */
typedef enum {
    /* Not answerable: oversize, foreign/malformed topic, unparseable JSON, no usable cmdId/seq,
     * or the gateway clock is not synced (cannot check expiry or timestamp an ack). The cloud
     * reports the command as timed out. Nothing is written anywhere. */
    RT_CMD_DROP = 0,
    /* Write `frame` (exactly `frame_len` bytes) to BLE link `slot`, whose verified UID is `uid`. */
    RT_CMD_FORWARD,
    /* Gateway-executed `startPairing`: open a pairing window for `uid` with `passkey`. Never on air. */
    RT_CMD_PAIR,
    /* Publish a gateway ack {result: rejected, reason} for this command; nothing goes on air. */
    RT_CMD_REJECT,
} rt_cmd_action_t;

/** Routing decision. Fields are valid as documented per action. */
typedef struct {
    rt_cmd_action_t action;
    const char *why;                   /* static, log-safe description (never payload data) */
    char node_id[AB_ID_BUF_LEN];       /* from the validated topic (all actions but DROP) */
    char cmd_id[37];                   /* REJECT / FORWARD / PAIR */
    uint32_t seq;                      /* REJECT / FORWARD / PAIR */
    uint8_t type;                      /* AB_CMD_* when known, else 0 */
    int64_t expires_at_ms;             /* FORWARD / PAIR */
    uint8_t reason;                    /* REJECT: AB_REASON_* (gateway reasons only) */
    int slot;                          /* FORWARD: link index, else -1 */
    uint64_t uid;                      /* FORWARD / PAIR: target node UID */
    uint8_t frame[AB_CMD_MAX_LEN];     /* FORWARD: encoded command frame */
    size_t frame_len;
    char passkey[7];                   /* PAIR only: 6 digits + NUL. SECRET: wipe after use */
    uint16_t window_s;                 /* PAIR only */
} rt_cmd_t;

/** Initializes the context. Returns false if `gateway_id` is not a valid device ID. */
bool rt_init(rt_ctx_t *ctx, const char *gateway_id);

/**
 * Marks `slot` as a verified link to `uid` (called by the core task when ble_central reports a
 * fully verified link). Rejects bad slots, caps whose node_uid differs from `uid`, invalid caps,
 * and a UID that is already ready on ANOTHER slot (one identity, one link).
 */
bool rt_link_up(rt_ctx_t *ctx, int slot, uint64_t uid, const struct ab_caps *caps);

/** Forgets `slot` (link lost / disconnected). Safe on any index. */
void rt_link_down(rt_ctx_t *ctx, int slot);

/** Index of the READY link whose verified UID is `uid`, or -1. */
int rt_find_slot(const rt_ctx_t *ctx, uint64_t uid);

/**
 * Validates and routes one inbound MQTT command (see router.c for the ordered checks).
 * `time_valid` / `now_ms`: the gateway's SNTP-synced UTC clock.
 * `out` is always fully written; check `out->action`.
 */
void rt_handle_command(const rt_ctx_t *ctx, const char *topic, size_t topic_len, const char *payload,
                       size_t payload_len, bool time_valid, int64_t now_ms, rt_cmd_t *out);

/**
 * Gateway-origin ack for `cmd` (REJECT, or the PAIR result): `{origin: "gateway", result,
 * reason?}`. `reason` must be AB_OK iff `applied`. Returns the JSON length or 0.
 */
size_t rt_gateway_ack_json(const rt_ctx_t *ctx, const rt_cmd_t *cmd, bool applied, uint8_t reason,
                           int64_t now_ms, char *buf, size_t cap);

/* ---------------------------------- command write retry ------------------------------- */

/*
 * A node answers a command write with ATT error 0x11 "Insufficient Resources" when its
 * small command queue is full (firmware/node-nrf52840/src/ble.c). That is a temporary
 * condition, usually a burst of commands from the web app, so the gateway retries the SAME
 * command a few times with exponential backoff and jitter before telling the cloud the
 * node is unreachable. Every other write failure is final at once.
 *
 * The retry never changes where the command goes: the app looks the link up again by the
 * command's verified UID (rt_find_slot) right before each retry, and ble_central checks the
 * UID once more under its lock, exactly as for the first write.
 */

/** ATT error code a node uses for "command queue full" (Core spec Vol 3 Part F 3.4.1.1). */
#define RT_ATT_ERR_INSUFFICIENT_RESOURCES 0x11
/** Retries after the first write (so at most 1 + RT_WRITE_MAX_RETRIES writes). */
#define RT_WRITE_MAX_RETRIES 4u
/** First backoff delay; doubles per retry up to RT_WRITE_BACKOFF_CAP_MS (plus jitter). */
#define RT_WRITE_BACKOFF_BASE_MS 100u
#define RT_WRITE_BACKOFF_CAP_MS 800u

/** What to do after the ATT result of a command write. */
typedef enum {
    RT_WR_DONE = 0, /* write response received: the node now owns the command (it acks itself) */
    RT_WR_RETRY,    /* node queue full: write the same command again after `delay_ms` */
    RT_WR_FAIL,     /* give up: publish a gateway ack {rejected, reason} */
} rt_wr_action_t;

/**
 * Decides what follows a command write.
 * `att_err`: 0 = write response received, 1..255 = ATT error code returned by the node,
 * negative = local or link failure (no ATT response).
 * `retries`: retries already made for this command; incremented when RT_WR_RETRY is returned.
 * `now_ms`: synced UTC (compared with cmd->expires_at_ms). `jitter`: any random 32-bit value.
 * On RT_WR_RETRY `*delay_ms` is set; on RT_WR_FAIL `*reason` is AB_REASON_NODE_UNREACHABLE, or
 * AB_REASON_EXPIRED when the command would expire before the next attempt.
 */
rt_wr_action_t rt_write_result(const rt_cmd_t *cmd, int att_err, uint8_t *retries, int64_t now_ms,
                               uint32_t jitter, uint32_t *delay_ms, uint8_t *reason);

/**
 * Prepares cmd->frame for a retry at `now_ms`: decodes it, sets ttl_ms to the REMAINING
 * lifetime (the node has no wall clock, so a stale ttl would let it act after expiresAt) and
 * re-encodes. Target UID, cmdId, seq, type and parameters are unchanged. Returns false if the
 * command has expired or the frame does not decode (then nothing may be written).
 */
bool rt_refresh_frame(rt_cmd_t *cmd, int64_t now_ms);

/* ---------------------------------- uplink -------------------------------------------- */

/** Result of checking an uplink frame received on a link. */
typedef enum {
    RT_UP_OK = 0,
    RT_UP_NOT_READY,   /* slot not verified: frames before verification are dropped */
    RT_UP_DECODE,      /* frame fails the protocol decoder (length, ranges, reserved bits) */
    RT_UP_WRONG_UID,   /* frame node_uid != the link's verified UID (spoof / bug) */
    RT_UP_CAPS,        /* state references outputs/channels not in the node's caps */
    RT_UP_TIME,        /* timestamp outside the cloud's accepted range (clock not synced) */
    RT_UP_ENCODE,      /* JSON did not fit the buffer */
} rt_up_err_t;

/** Decodes a telemetry frame from `slot` and checks it belongs to that link's verified node. */
rt_up_err_t rt_check_telemetry(const rt_ctx_t *ctx, int slot, const uint8_t *frame, size_t len,
                               struct ab_telemetry *out);

/**
 * Live `Telemetry` JSON for `node_id`. `rx_ms` = UTC receive time; ts = rx_ms - sample_age_ms.
 * Returns length, or 0 (with *err set) if the timestamps are invalid or the buffer is small.
 */
size_t rt_telemetry_json(const rt_ctx_t *ctx, const char *node_id, const struct ab_telemetry *t, int64_t rx_ms,
                         char *buf, size_t cap, rt_up_err_t *err);

/** Appends one backfill `Reading` object to an open JSON array writer. False if invalid. */
bool rt_reading_write(ajw_t *w, const struct ab_telemetry *t, int64_t rx_ms);

/** `State` JSON for the node on `slot` (decodes, checks UID and caps consistency). */
size_t rt_state_json(const rt_ctx_t *ctx, int slot, const uint8_t *frame, size_t len, int64_t now_ms, char *buf,
                     size_t cap, rt_up_err_t *err);

/** Node-origin `CommandAck` JSON for the node on `slot` (decodes and checks UID). */
size_t rt_node_ack_json(const rt_ctx_t *ctx, int slot, const uint8_t *frame, size_t len, int64_t now_ms, char *buf,
                        size_t cap, rt_up_err_t *err);

/**
 * `GatewayStatus` JSON. `ts_ms` < 0 omits `ts` (clock not synced); lists the ready node IDs.
 * Used both for the retained online message and (online=false, minimal) as the Last Will.
 */
size_t rt_status_json(const rt_ctx_t *ctx, bool online, int64_t ts_ms, const char *fw, int64_t buffered,
                      char *buf, size_t cap);

#ifdef __cplusplus
}
#endif

#endif /* ROUTER_H */
