/*
 * mqtt_link.h - the gateway's single MQTT 5 connection (esp-mqtt) to AWS IoT Core or the local
 * Mosquitto: mutual X.509 over TLS 1.2+, pinned CA, Last Will on the status topic, QoS 1,
 * exponential backoff with jitter, and pre-send topic/size checks.
 *
 * Credentials (client cert, key, CA) and the endpoint are passed in by the caller after being
 * read from encrypted NVS; nothing is compiled in. They are never logged.
 */
#ifndef MQTT_LINK_H
#define MQTT_LINK_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    MQ_EV_CONNECTED = 1,
    MQ_EV_DISCONNECTED,
    MQ_EV_PUBACK,   /* QoS 1 publish acknowledged; `reason` = MQTT 5 reason code (>= 0x80 failure) */
    MQ_EV_DELETED,  /* outbox expired a message before it was acknowledged */
    MQ_EV_COMMAND,  /* complete inbound message on our cmd subscription */
} mq_event_type_t;

/** Event delivered from the MQTT task. Pointers are only valid during the callback. */
typedef struct {
    mq_event_type_t type;
    int msg_id;
    uint8_t reason;
    const char *topic;
    size_t topic_len;
    const char *data;
    size_t data_len;
} mq_event_t;

typedef void (*mq_event_cb_t)(const mq_event_t *ev);

typedef struct {
    const char *uri;        /* must be mqtts:// */
    const char *gateway_id; /* = client ID = cert CN = IoT Thing name */
    const char *client_cert;
    const char *client_key;
    const char *ca_cert;    /* pinned CA: the ONLY trust anchor */
    const char *lwt_topic;
    const char *lwt_payload;
    const char *cmd_filter; /* autobrew/v1/gw/<gw>/node/+/cmd */
    mq_event_cb_t on_event; /* called in the MQTT task: must only copy + enqueue */
} mq_config_t;

/** Creates the client (does not connect until mq_network_up(true)). */
esp_err_t mq_init(const mq_config_t *cfg);

/** Tells the link whether IP connectivity exists; on "up" it connects / reconnects now. */
void mq_network_up(bool up);

/** True while the MQTT session is established. */
bool mq_connected(void);

/**
 * Publishes after the pre-send checks: topic must be one of our own uplink topics and
 * the payload <= MAX_WIRE_PAYLOAD_BYTES. Non-blocking (outbox). Returns the message id
 * (> 0 for QoS 1), or -1 if refused / not connected.
 */
int mq_publish(const char *topic, const char *payload, size_t len, int qos, bool retain);

/** Bytes currently held in the outbox (used to rate-limit backfill). */
int mq_outbox_bytes(void);

#ifdef __cplusplus
}
#endif

#endif /* MQTT_LINK_H */
