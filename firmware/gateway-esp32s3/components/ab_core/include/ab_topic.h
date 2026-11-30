/*
 * ab_topic.h - device IDs and MQTT topic contract (mirror of shared/src/ids.ts + topics.ts).
 *
 *   autobrew/v1/gw/{gatewayId}/node/{nodeId}/{telemetry|state|backfill|cmd|cmd/ack}
 *   autobrew/v1/gw/{gatewayId}/status
 *
 * IDs use the alphabet [a-z0-9-] (3..32 chars, alphanumeric at both ends), which excludes
 * every MQTT-significant character (`/`, `+`, `#`), so a validated ID can never inject
 * topic levels or wildcards. Builders refuse invalid IDs instead of producing a bad topic.
 */
#ifndef AB_TOPIC_H
#define AB_TOPIC_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define AB_ID_MIN_LEN 3u
#define AB_ID_MAX_LEN 32u
/** Buffer size for any device ID (+NUL). */
#define AB_ID_BUF_LEN (AB_ID_MAX_LEN + 1u)
/** Longest topic: root + gw id + node id + "cmd/ack" is well below this. */
#define AB_TOPIC_MAX_LEN 128u

typedef enum {
    AB_TOPIC_TELEMETRY = 0,
    AB_TOPIC_STATE,
    AB_TOPIC_BACKFILL,
    AB_TOPIC_CMD,
    AB_TOPIC_CMD_ACK,
} ab_topic_kind_t;

/** DEVICE_ID_PATTERN: ^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$ over exactly `len` bytes. */
bool ab_id_valid(const char *s, size_t len);

/** NUL-terminated variant of ab_id_valid. */
bool ab_id_valid_cstr(const char *s);

/** nodeId "n-" + 16 lower-case hex digits -> 64-bit UID (inverse of AB_NODE_ID_FMT). */
bool ab_uid_from_node_id(const char *s, size_t len, uint64_t *uid);

/** 64-bit UID -> canonical node ID; `buf` must hold AB_ID_BUF_LEN bytes. */
void ab_node_id_from_uid(uint64_t uid, char buf[AB_ID_BUF_LEN]);

/** Builds a node-scoped topic. Returns its length, or 0 if an ID is invalid / no room. */
size_t ab_topic_node(char *buf, size_t cap, const char *gateway_id, const char *node_id, ab_topic_kind_t kind);

/** Builds the gateway status (Last Will) topic. Returns its length or 0. */
size_t ab_topic_status(char *buf, size_t cap, const char *gateway_id);

/**
 * Parses an inbound command topic. Succeeds only for EXACTLY
 * `autobrew/v1/gw/<own_gateway_id>/node/<valid nodeId>/cmd`, copying the node ID out.
 */
bool ab_topic_parse_cmd(const char *topic, size_t len, const char *own_gateway_id, char node_id[AB_ID_BUF_LEN]);

/**
 * Pre-send check (team decision 2026-10-28): true only for a topic this gateway may publish
 * - its own node-scoped uplink (telemetry|state|backfill|cmd/ack) or its own status topic.
 */
bool ab_topic_uplink_allowed(const char *topic, size_t len, const char *own_gateway_id);

#ifdef __cplusplus
}
#endif

#endif /* AB_TOPIC_H */
