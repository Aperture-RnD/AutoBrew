/*
 * router.c - command routing (cloud -> node) and frame translation (node -> cloud).
 *
 * Read router.h first for the isolation invariant. Command path, end to end:
 *
 *   MQTT .../gw/<gw>/node/<nodeId>/cmd (QoS 1, mTLS, IoT policy limits us to our own topics)
 *     -> rt_handle_command(): size -> topic -> JSON -> addressability -> clock -> schema
 *        -> freshness -> gateway-executed? -> verified link lookup by UID -> encode
 *     -> RT_CMD_FORWARD: core task asks ble_central to write `frame` to `slot`;
 *        ble_central re-checks the slot's verified UID == `uid` at write time (the link may
 *        have changed since routing), then writes with response.
 *     -> node: decode, target_uid == own UID, replay check, caps, mode, persist, apply, ack.
 *     -> ack notify -> rt_node_ack_json() -> .../node/<nodeId>/cmd/ack (nodeId of the LINK).
 *
 * Every rejection that can be addressed (we know cmdId + seq + a valid topic node) is acked
 * with a gateway reason so the user sees an explicit error instead of a timeout.
 */
#include "router.h"

#include <string.h>

#include "ab_json.h"
#include "ab_util.h"

/* ------------------------------------------------------------------------------------ */
/* Link table                                                                           */
/* ------------------------------------------------------------------------------------ */

bool rt_init(rt_ctx_t *ctx, const char *gateway_id)
{
    memset(ctx, 0, sizeof *ctx);
    if (!ab_id_valid_cstr(gateway_id)) {
        return false;
    }
    const size_t n = strlen(gateway_id);
    memcpy(ctx->gateway_id, gateway_id, n + 1u);
    return true;
}

bool rt_link_up(rt_ctx_t *ctx, int slot, uint64_t uid, const struct ab_caps *caps)
{
    if (slot < 0 || slot >= RT_MAX_LINKS || caps == NULL) {
        return false;
    }
    /* The capabilities must come from the same node identity the bond says we talk to. */
    if (caps->node_uid != uid || !ab_caps_valid(caps)) {
        return false;
    }
    /* One identity = one link. If the same UID is already ready on another slot, something is
     * wrong (duplicate connection or spoof attempt): refuse rather than guess which is real. */
    for (int i = 0; i < RT_MAX_LINKS; i++) {
        if (i != slot && ctx->links[i].ready && ctx->links[i].uid == uid) {
            return false;
        }
    }
    rt_link_t *l = &ctx->links[slot];
    l->uid = uid;
    ab_node_id_from_uid(uid, l->node_id);
    l->caps = *caps;
    l->ready = true;
    return true;
}

void rt_link_down(rt_ctx_t *ctx, int slot)
{
    if (slot < 0 || slot >= RT_MAX_LINKS) {
        return;
    }
    memset(&ctx->links[slot], 0, sizeof ctx->links[slot]);
}

int rt_find_slot(const rt_ctx_t *ctx, uint64_t uid)
{
    for (int i = 0; i < RT_MAX_LINKS; i++) {
        if (ctx->links[i].ready && ctx->links[i].uid == uid) {
            return i;
        }
    }
    return -1;
}

/* ------------------------------------------------------------------------------------ */
/* Command parsing helpers                                                              */
/* ------------------------------------------------------------------------------------ */

/** Command type name -> AB_CMD_* (0 if unknown). Names mirror COMMAND_TYPES in shared/. */
static uint8_t cmd_type_from_tok(const char *js, const aj_tok_t *t)
{
    for (uint8_t code = 1u; code < 32u; code++) {
        const char *name = ab_cmd_type_name(code);
        if (name != NULL && aj_str_eq(js, t, name)) {
            return code;
        }
    }
    return 0u;
}

/* Allowed keys per command type = envelope + that variant's fields (strict objects). */
#define ENVELOPE_KEYS "v", "cmdId", "nodeId", "seq", "issuedAt", "expiresAt", "type"
static const char *const KEYS_SET_MODE[] = { ENVELOPE_KEYS, "mode", NULL };
static const char *const KEYS_SET_OUTPUT[] = { ENVELOPE_KEYS, "output", "state", "level", NULL };
static const char *const KEYS_SET_RULE[] = { ENVELOPE_KEYS, "rule", NULL };
static const char *const KEYS_SET_INTERVAL[] = { ENVELOPE_KEYS, "intervalS", NULL };
static const char *const KEYS_IDENTIFY[] = { ENVELOPE_KEYS, "durationS", NULL };
static const char *const KEYS_REQUEST_STATE[] = { ENVELOPE_KEYS, NULL };
static const char *const KEYS_START_PAIRING[] = { ENVELOPE_KEYS, "passkey", "windowS", NULL };
static const char *const KEYS_RULE[] = { "output", "ch", "trigger", "low", "high", "hysteresis", "enabled", NULL };

static const char *const *keys_for_type(uint8_t type)
{
    switch (type) {
    case AB_CMD_SET_MODE: return KEYS_SET_MODE;
    case AB_CMD_SET_OUTPUT: return KEYS_SET_OUTPUT;
    case AB_CMD_SET_RULE: return KEYS_SET_RULE;
    case AB_CMD_SET_REPORT_INTERVAL: return KEYS_SET_INTERVAL;
    case AB_CMD_IDENTIFY: return KEYS_IDENTIFY;
    case AB_CMD_REQUEST_STATE: return KEYS_REQUEST_STATE;
    case AB_CMD_START_PAIRING: return KEYS_START_PAIRING;
    default: return NULL;
    }
}

/** Required integer field in [min, max]. */
static bool get_int(const char *js, const aj_tok_t *toks, int obj, const char *key, int64_t min, int64_t max,
                    int64_t *out)
{
    const int i = aj_obj_get(js, toks, obj, key);
    return i >= 0 && aj_get_i64(js, &toks[i], min, max, out);
}

/** Required string field that must equal one of two literals; returns 0/1 index or -1. */
static int get_enum2(const char *js, const aj_tok_t *toks, int obj, const char *key, const char *a, const char *b)
{
    const int i = aj_obj_get(js, toks, obj, key);
    if (i < 0) {
        return -1;
    }
    if (aj_str_eq(js, &toks[i], a)) {
        return 0;
    }
    if (aj_str_eq(js, &toks[i], b)) {
        return 1;
    }
    return -1;
}

/**
 * Parses the `rule` object of setRule into the on-air struct. Thresholds a trigger does not
 * use must be JSON null (encoded as 0 on air); used ones must be numbers. Semantic range
 * checks (hysteresis bounds, clear band, |v| limit) are then enforced by ab_rule_valid()
 * through ab_cmd_encode().
 */
static bool parse_rule(const char *js, const aj_tok_t *toks, int obj, struct ab_rule *r)
{
    int64_t v;
    if (obj < 0 || toks[obj].type != AJ_OBJ || !aj_obj_keys_allowed(js, toks, obj, KEYS_RULE) ||
        toks[obj].size != 7u) {
        return false; /* strict: all 7 fields, nothing else */
    }
    if (!get_int(js, toks, obj, "output", 0, AB_MAX_OUTPUTS - 1, &v)) {
        return false;
    }
    r->output = (uint8_t)v;
    if (!get_int(js, toks, obj, "ch", 0, AB_MAX_CHANNELS - 1, &v)) {
        return false;
    }
    r->ch = (uint8_t)v;
    const int ti = aj_obj_get(js, toks, obj, "trigger");
    if (ti < 0) {
        return false;
    }
    if (aj_str_eq(js, &toks[ti], "above")) {
        r->trigger = AB_TRIGGER_ABOVE;
    } else if (aj_str_eq(js, &toks[ti], "below")) {
        r->trigger = AB_TRIGGER_BELOW;
    } else if (aj_str_eq(js, &toks[ti], "outside")) {
        r->trigger = AB_TRIGGER_OUTSIDE;
    } else {
        return false;
    }
    const bool need_low = r->trigger != AB_TRIGGER_ABOVE;
    const bool need_high = r->trigger != AB_TRIGGER_BELOW;
    const int li = aj_obj_get(js, toks, obj, "low");
    const int hi = aj_obj_get(js, toks, obj, "high");
    if (li < 0 || hi < 0) {
        return false;
    }
    r->low_e4 = 0;
    r->high_e4 = 0;
    if (need_low ? !aj_get_e4(js, &toks[li], AB_VALUE_ABS_MAX_E4, &r->low_e4) : toks[li].type != AJ_NULL) {
        return false;
    }
    if (need_high ? !aj_get_e4(js, &toks[hi], AB_VALUE_ABS_MAX_E4, &r->high_e4) : toks[hi].type != AJ_NULL) {
        return false;
    }
    const int hy = aj_obj_get(js, toks, obj, "hysteresis");
    if (hy < 0 || !aj_get_e4(js, &toks[hy], AB_RULE_HYST_MAX_E4, &r->hysteresis_e4)) {
        return false;
    }
    const int en = aj_obj_get(js, toks, obj, "enabled");
    bool enabled = false;
    if (en < 0 || !aj_get_bool(&toks[en], &enabled)) {
        return false;
    }
    r->enabled = enabled ? 1u : 0u;
    return ab_rule_valid(r);
}

/**
 * Parses the type-specific parameters into `c->p` (node commands) or the pairing fields of
 * `out` (startPairing). Returns false on any schema violation.
 */
static bool parse_params(const char *js, const aj_tok_t *toks, uint8_t type, struct ab_cmd *c, rt_cmd_t *out)
{
    int64_t v;
    switch (type) {
    case AB_CMD_SET_MODE: {
        const int m = get_enum2(js, toks, 0, "mode", "auto", "manual");
        if (m < 0) {
            return false;
        }
        c->p.set_mode.mode = m == 0 ? AB_MODE_AUTO : AB_MODE_MANUAL;
        return true;
    }
    case AB_CMD_SET_OUTPUT: {
        if (!get_int(js, toks, 0, "output", 0, AB_MAX_OUTPUTS - 1, &v)) {
            return false;
        }
        c->p.set_output.output = (uint8_t)v;
        const int s = get_enum2(js, toks, 0, "state", "off", "on");
        if (s < 0) {
            return false;
        }
        c->p.set_output.state = s == 0 ? AB_OUTPUT_OFF : AB_OUTPUT_ON;
        c->p.set_output.level = 0u;
        if (aj_obj_get(js, toks, 0, "level") >= 0) {
            /* level (1..100) only with state "on" (shared refineParams). */
            if (!get_int(js, toks, 0, "level", 1, 100, &v) || c->p.set_output.state != AB_OUTPUT_ON) {
                return false;
            }
            c->p.set_output.level = (uint8_t)v;
        }
        return true;
    }
    case AB_CMD_SET_RULE:
        return parse_rule(js, toks, aj_obj_get(js, toks, 0, "rule"), &c->p.set_rule);
    case AB_CMD_SET_REPORT_INTERVAL:
        if (!get_int(js, toks, 0, "intervalS", AB_REPORT_INTERVAL_MIN_S, AB_REPORT_INTERVAL_MAX_S, &v)) {
            return false;
        }
        c->p.set_report_interval.interval_s = (uint16_t)v;
        return true;
    case AB_CMD_IDENTIFY:
        if (!get_int(js, toks, 0, "durationS", 1, 60, &v)) {
            return false;
        }
        c->p.identify.duration_s = (uint8_t)v;
        return true;
    case AB_CMD_REQUEST_STATE:
        return true;
    case AB_CMD_START_PAIRING: {
        /* The passkey is SECRET (ADR-0006): copied only into out->passkey (RAM, wiped by the
         * caller after the pairing window), never logged, never echoed in an ack. */
        const int pk = aj_obj_get(js, toks, 0, "passkey");
        if (pk < 0 || toks[pk].type != AJ_STR || toks[pk].end - toks[pk].start != 6u) {
            return false;
        }
        for (uint16_t i = toks[pk].start; i < toks[pk].end; i++) {
            if (js[i] < '0' || js[i] > '9') {
                return false;
            }
        }
        if (!aj_get_str(js, &toks[pk], out->passkey, sizeof out->passkey)) {
            return false;
        }
        if (!get_int(js, toks, 0, "windowS", RT_PAIRING_WINDOW_MIN_S, RT_PAIRING_WINDOW_MAX_S, &v)) {
            return false;
        }
        out->window_s = (uint16_t)v;
        return true;
    }
    default:
        return false;
    }
}

/** Sets a REJECT decision with a gateway reason (only reasons a gateway may give). */
static void reject(rt_cmd_t *out, uint8_t reason, const char *why)
{
    out->action = RT_CMD_REJECT;
    out->reason = reason;
    out->why = why;
    out->slot = -1;
    out->frame_len = 0u;
    ab_wipe(out->passkey, sizeof out->passkey); /* a rejected startPairing keeps no passkey */
}

/* ------------------------------------------------------------------------------------ */
/* Command routing                                                                      */
/* ------------------------------------------------------------------------------------ */

void rt_handle_command(const rt_ctx_t *ctx, const char *topic, size_t topic_len, const char *payload,
                       size_t payload_len, bool time_valid, int64_t now_ms, rt_cmd_t *out)
{
    aj_tok_t toks[RT_MAX_CMD_TOKENS];
    struct ab_cmd cmd;
    int64_t v, issued_at, expires_at;

    memset(out, 0, sizeof *out);
    memset(&cmd, 0, sizeof cmd);
    out->action = RT_CMD_DROP;
    out->slot = -1;

    /* 1. Size first: never tokenize a hostile megabyte. */
    if (payload == NULL || payload_len == 0u || payload_len > RT_MAX_CMD_JSON) {
        out->why = "size";
        return;
    }

    /* 2. Topic: exactly our own `.../gw/<us>/node/<valid id>/cmd`. The IoT policy / broker ACL
     *    should make anything else impossible; if it happens anyway we do not act on it and we
     *    do not answer on a topic we did not validate. */
    if (!ab_topic_parse_cmd(topic, topic_len, ctx->gateway_id, out->node_id)) {
        out->why = "topic";
        out->node_id[0] = '\0';
        return;
    }

    /* 3. JSON must be a well-formed, strict document (no duplicate keys, bounded depth). */
    if (aj_parse(payload, payload_len, toks, RT_MAX_CMD_TOKENS) < 1) {
        out->why = "json";
        return;
    }

    /* 4. Addressability: an ack needs a valid cmdId (UUID v4/v7) and seq (1..2^32-1). Without
     *    them we cannot correlate a rejection, so the message is dropped. */
    const int ci = aj_obj_get(payload, toks, 0, "cmdId");
    if (ci < 0 || toks[ci].type != AJ_STR ||
        !ab_uuid_is_v4_or_v7(payload + toks[ci].start, (size_t)(toks[ci].end - toks[ci].start)) ||
        !ab_uuid_parse(payload + toks[ci].start, 36u, cmd.cmd_id)) {
        out->why = "cmdId";
        return;
    }
    memcpy(out->cmd_id, payload + toks[ci].start, 36u);
    out->cmd_id[36] = '\0';
    if (!get_int(payload, toks, 0, "seq", 1, 0xFFFFFFFFLL, &v)) {
        out->why = "seq";
        return;
    }
    out->seq = (uint32_t)v;
    cmd.seq = out->seq;

    /* 5. Clock: freshness and the ack's `ts` need synced UTC. Before the first SNTP sync we
     *    cannot tell a fresh command from a replayed stale one, so we do not act on it. */
    if (!time_valid || now_ms < RT_MIN_EPOCH_MS) {
        out->why = "clock not synced";
        return;
    }

    /* From here on every failure is answered with a gateway ack (explicit error in the UI). */

    /* 6. Envelope schema. */
    if (!get_int(payload, toks, 0, "v", 1, 1, &v)) {
        reject(out, AB_REASON_INVALID, "version");
        return;
    }
    /* Body nodeId must equal the topic nodeId: the topic is what the broker authorized. */
    const int ni = aj_obj_get(payload, toks, 0, "nodeId");
    if (ni < 0 || !aj_str_eq(payload, &toks[ni], out->node_id)) {
        reject(out, AB_REASON_INVALID, "nodeId mismatch");
        return;
    }
    if (!get_int(payload, toks, 0, "issuedAt", RT_MIN_EPOCH_MS, RT_MAX_EPOCH_MS, &issued_at) ||
        !get_int(payload, toks, 0, "expiresAt", RT_MIN_EPOCH_MS, RT_MAX_EPOCH_MS, &expires_at) ||
        expires_at - issued_at < RT_CMD_TTL_MIN_MS || expires_at - issued_at > RT_CMD_TTL_MAX_MS) {
        reject(out, AB_REASON_INVALID, "ttl");
        return;
    }
    out->expires_at_ms = expires_at;
    const int ti = aj_obj_get(payload, toks, 0, "type");
    const uint8_t type = ti < 0 ? 0u : cmd_type_from_tok(payload, &toks[ti]);
    const char *const *allowed = keys_for_type(type);
    if (allowed == NULL) {
        reject(out, AB_REASON_INVALID, "type");
        return;
    }
    out->type = type;
    cmd.type = type;
    /* Strict object: unknown fields are rejected (mass-assignment defense). */
    if (!aj_obj_keys_allowed(payload, toks, 0, allowed) || !parse_params(payload, toks, type, &cmd, out)) {
        reject(out, AB_REASON_INVALID, "params");
        return;
    }
    if (type == AB_CMD_START_PAIRING && expires_at - issued_at < (int64_t)out->window_s * 1000) {
        reject(out, AB_REASON_INVALID, "ttl < window");
        return;
    }

    /* 7. Freshness (checkCommandFreshness in shared/): tolerate 2 s of skew for commands that
     *    look issued in the future; never act at or after expiresAt. */
    if (issued_at > now_ms + RT_CLOCK_SKEW_MS) {
        reject(out, AB_REASON_INVALID, "not yet valid");
        return;
    }
    if (now_ms >= expires_at) {
        reject(out, AB_REASON_EXPIRED, "expired");
        return;
    }

    /* 8. Gateway-executed commands are handled here and NEVER go on air (ADR-0006 rev. 2). */
    if (type == AB_CMD_START_PAIRING) {
        if (!ab_uid_from_node_id(out->node_id, strlen(out->node_id), &out->uid)) {
            reject(out, AB_REASON_INVALID, "node id not uid-derived");
            return;
        }
        out->action = RT_CMD_PAIR;
        out->why = "pair";
        return;
    }

    /* 9. Node command: find the link whose VERIFIED identity is the topic's node. The UID is
     *    re-derived from the validated nodeId; the slot is never taken from the message. If that
     *    node is not connected (or not yet verified), the command is NOT sent anywhere else. */
    uint64_t uid;
    if (!ab_uid_from_node_id(out->node_id, strlen(out->node_id), &uid)) {
        reject(out, AB_REASON_NODE_UNREACHABLE, "not a BLE node id");
        return;
    }
    const int slot = rt_find_slot(ctx, uid);
    if (slot < 0) {
        reject(out, AB_REASON_NODE_UNREACHABLE, "node not connected");
        return;
    }

    /* 10. Encode for the air. target_uid is the verified link UID (== uid), so even a wrong
     *     write would be rejected by the node as wrong_target. ttl_ms is the REMAINING lifetime
     *     (the node has no wall clock), capped at the protocol maximum. ab_cmd_encode re-runs
     *     ab_cmd_validate (ranges, seq >= 1, ttl) and refuses anything invalid. */
    cmd.target_uid = ctx->links[slot].uid;
    const int64_t remaining = expires_at - now_ms;
    cmd.ttl_ms = (uint32_t)(remaining > (int64_t)AB_CMD_TTL_MAX_MS ? (int64_t)AB_CMD_TTL_MAX_MS : remaining);
    out->frame_len = ab_cmd_encode(&cmd, out->frame, sizeof out->frame);
    if (out->frame_len == 0u) {
        reject(out, AB_REASON_INVALID, "encode");
        return;
    }

    /* 11. Forward to exactly this slot. */
    out->action = RT_CMD_FORWARD;
    out->slot = slot;
    out->uid = uid;
    out->why = "forward";
}

/* ------------------------------------------------------------------------------------ */
/* Command write retry (see router.h)                                                   */
/* ------------------------------------------------------------------------------------ */

rt_wr_action_t rt_write_result(const rt_cmd_t *cmd, int att_err, uint8_t *retries, int64_t now_ms,
                               uint32_t jitter, uint32_t *delay_ms, uint8_t *reason)
{
    *delay_ms = 0u;
    *reason = AB_REASON_NODE_UNREACHABLE;
    if (att_err == 0) {
        return RT_WR_DONE;
    }
    /* Only "queue full" is temporary. Authentication, length or "unlikely" errors, and a
     * write that never got an ATT response (link lost, timeout), will not improve by
     * retrying, and a lost link may come back as a different connection. */
    if (att_err != RT_ATT_ERR_INSUFFICIENT_RESOURCES || *retries >= RT_WRITE_MAX_RETRIES) {
        return RT_WR_FAIL;
    }
    /* Exponential backoff: 100, 200, 400, 800 ms, plus up to half of that as jitter so two
     * gateways (or two queued commands) don't retry in lockstep. Worst case about 2.25 s. */
    uint32_t base = RT_WRITE_BACKOFF_BASE_MS << *retries;
    if (base > RT_WRITE_BACKOFF_CAP_MS) {
        base = RT_WRITE_BACKOFF_CAP_MS;
    }
    const uint32_t delay = base + jitter % (base / 2u + 1u);
    /* Never schedule a write the node would have to refuse as expired: report it now. The
     * frame's ttl must still be at least 1 ms when it is written (ab_cmd_validate). */
    if (now_ms + (int64_t)delay >= cmd->expires_at_ms) {
        *reason = AB_REASON_EXPIRED;
        return RT_WR_FAIL;
    }
    *retries = (uint8_t)(*retries + 1u);
    *delay_ms = delay;
    return RT_WR_RETRY;
}

bool rt_refresh_frame(rt_cmd_t *cmd, int64_t now_ms)
{
    struct ab_cmd c;
    if (cmd->frame_len == 0u || cmd->frame_len > sizeof cmd->frame ||
        ab_cmd_decode(cmd->frame, cmd->frame_len, &c) != AB_OK) {
        return false;
    }
    const int64_t remaining = cmd->expires_at_ms - now_ms;
    if (remaining <= 0) {
        return false;
    }
    c.ttl_ms = (uint32_t)(remaining > (int64_t)AB_CMD_TTL_MAX_MS ? (int64_t)AB_CMD_TTL_MAX_MS : remaining);
    /* Re-encode into a scratch buffer so a failure leaves the original frame untouched. */
    uint8_t buf[AB_CMD_MAX_LEN];
    const size_t n = ab_cmd_encode(&c, buf, sizeof buf);
    if (n != cmd->frame_len) {
        return false; /* same command, same length: anything else is a bug */
    }
    memcpy(cmd->frame, buf, n);
    return true;
}

/* ------------------------------------------------------------------------------------ */
/* Uplink JSON                                                                          */
/* ------------------------------------------------------------------------------------ */

/** Writes the faults bitmask as an array of names (unknown bits never reach here). */
static void write_faults(ajw_t *w, uint16_t faults)
{
    ajw_arr_begin(w);
    for (uint8_t bit = 0u; bit < 16u; bit++) {
        const char *name = ab_fault_name(bit);
        if ((faults & (1u << bit)) != 0u && name != NULL) {
            ajw_str(w, name);
        }
    }
    ajw_arr_end(w);
}

static void write_outputs(ajw_t *w, const struct ab_output *o, uint8_t n)
{
    ajw_arr_begin(w);
    for (uint8_t i = 0u; i < n; i++) {
        ajw_obj_begin(w);
        ajw_key(w, "id");
        ajw_i64(w, o[i].id);
        ajw_key(w, "kind");
        ajw_str(w, ab_output_kind_name(o[i].kind));
        ajw_key(w, "state");
        ajw_str(w, o[i].state == AB_OUTPUT_ON ? "on" : "off");
        if (o[i].level != 0u) {
            ajw_key(w, "level");
            ajw_i64(w, o[i].level);
        }
        ajw_obj_end(w);
    }
    ajw_arr_end(w);
}

static const char *trigger_name(uint8_t t)
{
    switch (t) {
    case AB_TRIGGER_ABOVE: return "above";
    case AB_TRIGGER_BELOW: return "below";
    default: return "outside";
    }
}

static void write_rules(ajw_t *w, const struct ab_rule *r, uint8_t n)
{
    ajw_arr_begin(w);
    for (uint8_t i = 0u; i < n; i++) {
        ajw_obj_begin(w);
        ajw_key(w, "output");
        ajw_i64(w, r[i].output);
        ajw_key(w, "ch");
        ajw_i64(w, r[i].ch);
        ajw_key(w, "trigger");
        ajw_str(w, trigger_name(r[i].trigger));
        /* Unused thresholds are 0 on air and null on the wire (Rule schema). */
        ajw_key(w, "low");
        if (r[i].trigger == AB_TRIGGER_ABOVE) {
            ajw_null(w);
        } else {
            ajw_e4(w, r[i].low_e4);
        }
        ajw_key(w, "high");
        if (r[i].trigger == AB_TRIGGER_BELOW) {
            ajw_null(w);
        } else {
            ajw_e4(w, r[i].high_e4);
        }
        ajw_key(w, "hysteresis");
        ajw_e4(w, r[i].hysteresis_e4);
        ajw_key(w, "enabled");
        ajw_bool(w, r[i].enabled != 0u);
        ajw_obj_end(w);
    }
    ajw_arr_end(w);
}

/** Envelope fields every node-scoped uplink starts with. */
static void write_envelope(ajw_t *w, const rt_ctx_t *ctx, const char *node_id)
{
    ajw_key(w, "v");
    ajw_i64(w, 1);
    ajw_key(w, "gatewayId");
    ajw_str(w, ctx->gateway_id);
    ajw_key(w, "nodeId");
    ajw_str(w, node_id);
}

/** Reading fields shared by live telemetry and backfill readings (shared/ readingShape). */
static bool write_reading_fields(ajw_t *w, const struct ab_telemetry *t, int64_t rx_ms)
{
    const int64_t ts = rx_ms - (int64_t)t->sample_age_ms;
    /* The cloud rejects times outside [2024, 2100): never publish an unsynced clock. */
    if (ts < RT_MIN_EPOCH_MS || rx_ms > RT_MAX_EPOCH_MS) {
        return false;
    }
    ajw_key(w, "seq");
    ajw_i64(w, t->seq);
    ajw_key(w, "ts");
    ajw_i64(w, ts);
    ajw_key(w, "rxTs");
    ajw_i64(w, rx_ms);
    ajw_key(w, "mode");
    ajw_str(w, ab_mode_name(t->mode));
    ajw_key(w, "channels");
    ajw_arr_begin(w);
    for (uint8_t i = 0u; i < t->n_channels; i++) {
        const struct ab_channel *c = &t->channels[i];
        ajw_obj_begin(w);
        ajw_key(w, "ch");
        ajw_i64(w, c->ch);
        ajw_key(w, "kind");
        ajw_str(w, ab_channel_kind_name(c->kind));
        ajw_key(w, "unit");
        ajw_str(w, ab_unit_name(c->unit));
        ajw_key(w, "value");
        if (c->status == AB_CH_OK) {
            ajw_e4(w, c->value_e4);
        } else {
            ajw_null(w); /* faulted channel: value null (fail-loud, never a fake 0) */
        }
        ajw_key(w, "status");
        ajw_str(w, c->status == AB_CH_OK ? "ok" : "fault");
        ajw_obj_end(w);
    }
    ajw_arr_end(w);
    ajw_key(w, "outputs");
    write_outputs(w, t->outputs, t->n_outputs);
    ajw_key(w, "faults");
    write_faults(w, t->faults);
    return true;
}

rt_up_err_t rt_check_telemetry(const rt_ctx_t *ctx, int slot, const uint8_t *frame, size_t len,
                               struct ab_telemetry *out)
{
    if (slot < 0 || slot >= RT_MAX_LINKS || !ctx->links[slot].ready) {
        return RT_UP_NOT_READY;
    }
    if (!ab_telemetry_decode(frame, len, out)) {
        return RT_UP_DECODE;
    }
    /* A verified link may only speak for its own node. */
    if (out->node_uid != ctx->links[slot].uid) {
        return RT_UP_WRONG_UID;
    }
    return RT_UP_OK;
}

size_t rt_telemetry_json(const rt_ctx_t *ctx, const char *node_id, const struct ab_telemetry *t, int64_t rx_ms,
                         char *buf, size_t cap, rt_up_err_t *err)
{
    ajw_t w;
    ajw_init(&w, buf, cap);
    ajw_obj_begin(&w);
    write_envelope(&w, ctx, node_id);
    if (!write_reading_fields(&w, t, rx_ms)) {
        *err = RT_UP_TIME;
        return 0u;
    }
    ajw_obj_end(&w);
    const size_t n = ajw_finish(&w);
    *err = n == 0u ? RT_UP_ENCODE : RT_UP_OK;
    return n;
}

bool rt_reading_write(ajw_t *w, const struct ab_telemetry *t, int64_t rx_ms)
{
    ajw_obj_begin(w);
    if (!write_reading_fields(w, t, rx_ms)) {
        w->err = true;
        return false;
    }
    ajw_obj_end(w);
    return !w->err;
}

/** State consistency with caps (shared State.superRefine): outputs/rules must exist. */
static bool state_matches_caps(const struct ab_state *s, const struct ab_caps *caps)
{
    for (uint8_t i = 0u; i < s->n_outputs; i++) {
        bool found = false;
        for (uint8_t k = 0u; k < caps->n_outputs; k++) {
            found = found || (caps->outputs[k].id == s->outputs[i].id && caps->outputs[k].kind == s->outputs[i].kind);
        }
        if (!found) {
            return false;
        }
    }
    for (uint8_t i = 0u; i < s->n_rules; i++) {
        bool out_ok = false, ch_ok = false;
        for (uint8_t k = 0u; k < caps->n_outputs; k++) {
            out_ok = out_ok || caps->outputs[k].id == s->rules[i].output;
        }
        for (uint8_t k = 0u; k < caps->n_channels; k++) {
            ch_ok = ch_ok || caps->channels[k].ch == s->rules[i].ch;
        }
        if (!out_ok || !ch_ok) {
            return false;
        }
    }
    return true;
}

size_t rt_state_json(const rt_ctx_t *ctx, int slot, const uint8_t *frame, size_t len, int64_t now_ms, char *buf,
                     size_t cap, rt_up_err_t *err)
{
    struct ab_state s;
    if (slot < 0 || slot >= RT_MAX_LINKS || !ctx->links[slot].ready) {
        *err = RT_UP_NOT_READY;
        return 0u;
    }
    const rt_link_t *l = &ctx->links[slot];
    if (!ab_state_decode(frame, len, &s)) {
        *err = RT_UP_DECODE;
        return 0u;
    }
    if (s.node_uid != l->uid) {
        *err = RT_UP_WRONG_UID;
        return 0u;
    }
    if (!state_matches_caps(&s, &l->caps)) {
        *err = RT_UP_CAPS;
        return 0u;
    }
    if (now_ms < RT_MIN_EPOCH_MS || now_ms > RT_MAX_EPOCH_MS) {
        *err = RT_UP_TIME;
        return 0u;
    }
    ajw_t w;
    ajw_init(&w, buf, cap);
    ajw_obj_begin(&w);
    write_envelope(&w, ctx, l->node_id);
    ajw_key(&w, "ts");
    ajw_i64(&w, now_ms);
    /* fw "major.minor.patch" from three u8 (always a valid SemVer core). */
    char fw[12]; /* "255.255.255" + NUL */
    {
        size_t p = 0u;
        const uint8_t parts[3] = { s.fw_major, s.fw_minor, s.fw_patch };
        for (size_t i = 0u; i < 3u; i++) {
            uint8_t x = parts[i];
            char d[3];
            size_t n = 0u;
            do {
                d[n++] = (char)('0' + (char)(x % 10u));
                x = (uint8_t)(x / 10u);
            } while (x != 0u);
            while (n > 0u) {
                fw[p++] = d[--n];
            }
            if (i < 2u) {
                fw[p++] = '.';
            }
        }
        fw[p] = '\0';
    }
    ajw_key(&w, "fw");
    ajw_str(&w, fw);
    ajw_key(&w, "proto");
    ajw_i64(&w, AB_PROTO_VERSION);
    ajw_key(&w, "caps");
    ajw_obj_begin(&w);
    ajw_key(&w, "channels");
    ajw_arr_begin(&w);
    for (uint8_t i = 0u; i < l->caps.n_channels; i++) {
        ajw_obj_begin(&w);
        ajw_key(&w, "ch");
        ajw_i64(&w, l->caps.channels[i].ch);
        ajw_key(&w, "kind");
        ajw_str(&w, ab_channel_kind_name(l->caps.channels[i].kind));
        ajw_key(&w, "unit");
        ajw_str(&w, ab_unit_name(l->caps.channels[i].unit));
        ajw_obj_end(&w);
    }
    ajw_arr_end(&w);
    ajw_key(&w, "outputs");
    ajw_arr_begin(&w);
    for (uint8_t i = 0u; i < l->caps.n_outputs; i++) {
        ajw_obj_begin(&w);
        ajw_key(&w, "id");
        ajw_i64(&w, l->caps.outputs[i].id);
        ajw_key(&w, "kind");
        ajw_str(&w, ab_output_kind_name(l->caps.outputs[i].kind));
        ajw_obj_end(&w);
    }
    ajw_arr_end(&w);
    ajw_obj_end(&w);
    ajw_key(&w, "mode");
    ajw_str(&w, ab_mode_name(s.mode));
    ajw_key(&w, "outputs");
    write_outputs(&w, s.outputs, s.n_outputs);
    ajw_key(&w, "rules");
    write_rules(&w, s.rules, s.n_rules);
    ajw_key(&w, "faults");
    write_faults(&w, s.faults);
    ajw_key(&w, "reportIntervalS");
    ajw_i64(&w, s.report_interval_s);
    ajw_key(&w, "cmdSeq");
    ajw_i64(&w, s.cmd_seq);
    ajw_obj_end(&w);
    const size_t n = ajw_finish(&w);
    *err = n == 0u ? RT_UP_ENCODE : RT_UP_OK;
    return n;
}

size_t rt_node_ack_json(const rt_ctx_t *ctx, int slot, const uint8_t *frame, size_t len, int64_t now_ms, char *buf,
                        size_t cap, rt_up_err_t *err)
{
    struct ab_ack a;
    char cmd_id[37];
    if (slot < 0 || slot >= RT_MAX_LINKS || !ctx->links[slot].ready) {
        *err = RT_UP_NOT_READY;
        return 0u;
    }
    const rt_link_t *l = &ctx->links[slot];
    if (!ab_ack_decode(frame, len, &a)) {
        *err = RT_UP_DECODE;
        return 0u;
    }
    /* The ack is published on the topic of the LINK's verified node, and must name it. */
    if (a.node_uid != l->uid) {
        *err = RT_UP_WRONG_UID;
        return 0u;
    }
    ab_uuid_format(a.cmd_id, cmd_id);
    if (!ab_uuid_is_v4_or_v7(cmd_id, 36u)) {
        *err = RT_UP_DECODE; /* the cloud only issues v4/v7 cmdIds */
        return 0u;
    }
    if (now_ms < RT_MIN_EPOCH_MS || now_ms > RT_MAX_EPOCH_MS) {
        *err = RT_UP_TIME;
        return 0u;
    }
    ajw_t w;
    ajw_init(&w, buf, cap);
    ajw_obj_begin(&w);
    write_envelope(&w, ctx, l->node_id);
    ajw_key(&w, "cmdId");
    ajw_str(&w, cmd_id);
    ajw_key(&w, "seq");
    ajw_i64(&w, a.seq);
    ajw_key(&w, "ts");
    ajw_i64(&w, now_ms);
    ajw_key(&w, "origin");
    ajw_str(&w, "node");
    ajw_key(&w, "result");
    ajw_str(&w, a.result == AB_RESULT_APPLIED ? "applied" : "rejected");
    if (a.result != AB_RESULT_APPLIED) {
        ajw_key(&w, "reason");
        ajw_str(&w, ab_reason_name(a.reason));
    }
    /* Always the node's resulting reported state (never assume a command worked). */
    ajw_key(&w, "reportedState");
    ajw_obj_begin(&w);
    ajw_key(&w, "mode");
    ajw_str(&w, ab_mode_name(a.mode));
    ajw_key(&w, "outputs");
    write_outputs(&w, a.outputs, a.n_outputs);
    ajw_key(&w, "rules");
    write_rules(&w, a.rules, a.n_rules);
    ajw_key(&w, "faults");
    write_faults(&w, a.faults);
    ajw_obj_end(&w);
    ajw_obj_end(&w);
    const size_t n = ajw_finish(&w);
    *err = n == 0u ? RT_UP_ENCODE : RT_UP_OK;
    return n;
}

size_t rt_gateway_ack_json(const rt_ctx_t *ctx, const rt_cmd_t *cmd, bool applied, uint8_t reason,
                           int64_t now_ms, char *buf, size_t cap)
{
    /* Only the reasons a GATEWAY may give (shared GATEWAY_REJECT_REASONS). */
    const bool gw_reason = reason == AB_REASON_INVALID || reason == AB_REASON_EXPIRED ||
                           reason == AB_REASON_NODE_UNREACHABLE || reason == AB_REASON_BUSY ||
                           reason == AB_REASON_PAIRING_FAILED || reason == AB_REASON_INTERNAL;
    if (cmd->node_id[0] == '\0' || cmd->cmd_id[0] == '\0' || cmd->seq == 0u || (applied != (reason == AB_OK)) ||
        (!applied && !gw_reason) || now_ms < RT_MIN_EPOCH_MS || now_ms > RT_MAX_EPOCH_MS) {
        return 0u;
    }
    /* A gateway may claim `applied` only for gateway-executed commands (ingest enforces it too). */
    if (applied && cmd->type != AB_CMD_START_PAIRING) {
        return 0u;
    }
    ajw_t w;
    ajw_init(&w, buf, cap);
    ajw_obj_begin(&w);
    write_envelope(&w, ctx, cmd->node_id);
    ajw_key(&w, "cmdId");
    ajw_str(&w, cmd->cmd_id);
    ajw_key(&w, "seq");
    ajw_i64(&w, cmd->seq);
    ajw_key(&w, "ts");
    ajw_i64(&w, now_ms);
    ajw_key(&w, "origin");
    ajw_str(&w, "gateway");
    ajw_key(&w, "result");
    ajw_str(&w, applied ? "applied" : "rejected");
    if (!applied) {
        ajw_key(&w, "reason");
        ajw_str(&w, ab_reason_name(reason));
    }
    ajw_obj_end(&w);
    return ajw_finish(&w);
}

size_t rt_status_json(const rt_ctx_t *ctx, bool online, int64_t ts_ms, const char *fw, int64_t buffered,
                      char *buf, size_t cap)
{
    ajw_t w;
    ajw_init(&w, buf, cap);
    ajw_obj_begin(&w);
    ajw_key(&w, "v");
    ajw_i64(&w, 1);
    ajw_key(&w, "gatewayId");
    ajw_str(&w, ctx->gateway_id);
    ajw_key(&w, "online");
    ajw_bool(&w, online);
    if (online) {
        if (ts_ms >= RT_MIN_EPOCH_MS && ts_ms <= RT_MAX_EPOCH_MS) {
            ajw_key(&w, "ts");
            ajw_i64(&w, ts_ms);
        }
        if (fw != NULL) {
            ajw_key(&w, "fw");
            ajw_str(&w, fw);
        }
        if (buffered >= 0) {
            ajw_key(&w, "buffered");
            ajw_i64(&w, buffered > 0xFFFFFFFFLL ? 0xFFFFFFFFLL : buffered);
        }
        ajw_key(&w, "nodes");
        ajw_arr_begin(&w);
        for (int i = 0; i < RT_MAX_LINKS; i++) {
            if (ctx->links[i].ready) {
                ajw_str(&w, ctx->links[i].node_id);
            }
        }
        ajw_arr_end(&w);
    }
    ajw_obj_end(&w);
    return ajw_finish(&w);
}
