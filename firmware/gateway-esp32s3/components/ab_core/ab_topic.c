/*
 * ab_topic.c - device ID validation and topic building/parsing (see ab_topic.h).
 */
#include "ab_topic.h"

#include <string.h>

#define TOPIC_ROOT "autobrew/v1/gw/"

static const char *const KIND_SUFFIX[] = {
    [AB_TOPIC_TELEMETRY] = "telemetry",
    [AB_TOPIC_STATE] = "state",
    [AB_TOPIC_BACKFILL] = "backfill",
    [AB_TOPIC_CMD] = "cmd",
    [AB_TOPIC_CMD_ACK] = "cmd/ack",
};

static bool is_alnum_lc(char c)
{
    return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
}

bool ab_id_valid(const char *s, size_t len)
{
    if (s == NULL || len < AB_ID_MIN_LEN || len > AB_ID_MAX_LEN) {
        return false;
    }
    if (!is_alnum_lc(s[0]) || !is_alnum_lc(s[len - 1u])) {
        return false;
    }
    for (size_t i = 1u; i + 1u < len; i++) {
        if (!is_alnum_lc(s[i]) && s[i] != '-') {
            return false;
        }
    }
    return true;
}

bool ab_id_valid_cstr(const char *s)
{
    if (s == NULL) {
        return false;
    }
    size_t n = 0u;
    while (n <= AB_ID_MAX_LEN && s[n] != '\0') { /* bounded strlen (strnlen is not C11) */
        n++;
    }
    return ab_id_valid(s, n);
}

bool ab_uid_from_node_id(const char *s, size_t len, uint64_t *uid)
{
    if (s == NULL || len != 18u || s[0] != 'n' || s[1] != '-') {
        return false;
    }
    uint64_t v = 0u;
    for (size_t i = 2u; i < 18u; i++) {
        const char c = s[i];
        uint64_t d;
        if (c >= '0' && c <= '9') {
            d = (uint64_t)(c - '0');
        } else if (c >= 'a' && c <= 'f') {
            d = (uint64_t)(c - 'a') + 10u;
        } else {
            return false; /* upper-case hex is not canonical (IDs compare byte-for-byte) */
        }
        v = (v << 4) | d;
    }
    *uid = v;
    return true;
}

void ab_node_id_from_uid(uint64_t uid, char buf[AB_ID_BUF_LEN])
{
    static const char hex[] = "0123456789abcdef";
    buf[0] = 'n';
    buf[1] = '-';
    for (size_t i = 0u; i < 16u; i++) {
        buf[2u + i] = hex[(uid >> (60u - 4u * i)) & 0xfu];
    }
    buf[18] = '\0';
}

/** Appends `s` (length n) to buf at *pos; false on overflow (leaves room for the NUL). */
static bool append(char *buf, size_t cap, size_t *pos, const char *s, size_t n)
{
    if (n >= cap - *pos) {
        return false;
    }
    memcpy(buf + *pos, s, n);
    *pos += n;
    return true;
}

size_t ab_topic_node(char *buf, size_t cap, const char *gateway_id, const char *node_id, ab_topic_kind_t kind)
{
    size_t pos = 0u;
    if (buf == NULL || cap == 0u || (unsigned)kind > (unsigned)AB_TOPIC_CMD_ACK ||
        !ab_id_valid_cstr(gateway_id) || !ab_id_valid_cstr(node_id)) {
        return 0u;
    }
    const char *suffix = KIND_SUFFIX[kind];
    if (!append(buf, cap, &pos, TOPIC_ROOT, sizeof TOPIC_ROOT - 1u) ||
        !append(buf, cap, &pos, gateway_id, strlen(gateway_id)) || !append(buf, cap, &pos, "/node/", 6u) ||
        !append(buf, cap, &pos, node_id, strlen(node_id)) || !append(buf, cap, &pos, "/", 1u) ||
        !append(buf, cap, &pos, suffix, strlen(suffix))) {
        buf[0] = '\0';
        return 0u;
    }
    buf[pos] = '\0';
    return pos;
}

size_t ab_topic_status(char *buf, size_t cap, const char *gateway_id)
{
    size_t pos = 0u;
    if (buf == NULL || cap == 0u || !ab_id_valid_cstr(gateway_id)) {
        return 0u;
    }
    if (!append(buf, cap, &pos, TOPIC_ROOT, sizeof TOPIC_ROOT - 1u) ||
        !append(buf, cap, &pos, gateway_id, strlen(gateway_id)) || !append(buf, cap, &pos, "/status", 7u)) {
        buf[0] = '\0';
        return 0u;
    }
    buf[pos] = '\0';
    return pos;
}

/**
 * Matches `autobrew/v1/gw/<own>/node/<id>/` at the start of `topic`; on success returns the
 * offset of the remaining kind suffix and the node ID span.
 */
static bool match_node_prefix(const char *topic, size_t len, const char *own, size_t *rest, size_t *id_off,
                              size_t *id_len)
{
    const size_t root_n = sizeof TOPIC_ROOT - 1u;
    const size_t own_n = strlen(own);
    size_t p = 0u;
    if (len < root_n || memcmp(topic, TOPIC_ROOT, root_n) != 0) {
        return false;
    }
    p = root_n;
    if (len - p < own_n || memcmp(topic + p, own, own_n) != 0) {
        return false;
    }
    p += own_n;
    if (len - p < 6u || memcmp(topic + p, "/node/", 6u) != 0) {
        return false;
    }
    p += 6u;
    const char *slash = memchr(topic + p, '/', len - p);
    if (slash == NULL) {
        return false;
    }
    *id_off = p;
    *id_len = (size_t)(slash - (topic + p));
    *rest = *id_off + *id_len + 1u;
    return ab_id_valid(topic + p, *id_len);
}

bool ab_topic_parse_cmd(const char *topic, size_t len, const char *own_gateway_id, char node_id[AB_ID_BUF_LEN])
{
    size_t rest, id_off, id_len;
    if (topic == NULL || len == 0u || len > AB_TOPIC_MAX_LEN || !ab_id_valid_cstr(own_gateway_id)) {
        return false;
    }
    if (!match_node_prefix(topic, len, own_gateway_id, &rest, &id_off, &id_len)) {
        return false;
    }
    if (len - rest != 3u || memcmp(topic + rest, "cmd", 3u) != 0) {
        return false;
    }
    memcpy(node_id, topic + id_off, id_len);
    node_id[id_len] = '\0';
    return true;
}

bool ab_topic_uplink_allowed(const char *topic, size_t len, const char *own_gateway_id)
{
    size_t rest, id_off, id_len;
    if (topic == NULL || len == 0u || len > AB_TOPIC_MAX_LEN || !ab_id_valid_cstr(own_gateway_id)) {
        return false;
    }
    char status[AB_TOPIC_MAX_LEN];
    const size_t sn = ab_topic_status(status, sizeof status, own_gateway_id);
    if (sn == len && memcmp(topic, status, len) == 0) {
        return true;
    }
    if (!match_node_prefix(topic, len, own_gateway_id, &rest, &id_off, &id_len)) {
        return false;
    }
    static const ab_topic_kind_t uplinks[] = { AB_TOPIC_TELEMETRY, AB_TOPIC_STATE, AB_TOPIC_BACKFILL,
                                               AB_TOPIC_CMD_ACK };
    for (size_t i = 0u; i < sizeof uplinks / sizeof uplinks[0]; i++) {
        const char *s = KIND_SUFFIX[uplinks[i]];
        const size_t n = strlen(s);
        if (len - rest == n && memcmp(topic + rest, s, n) == 0) {
            return true;
        }
    }
    return false; /* includes `cmd`: a gateway never publishes commands */
}
