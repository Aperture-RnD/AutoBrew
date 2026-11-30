/*
 * mqtt_link.c - esp-mqtt wrapper: MQTT 5, mTLS with a pinned CA, LWT, QoS 1, backoff+jitter.
 *
 * Why MQTT 5 (team decision 2026-10-28): a broker / IoT Core rejection (e.g. 0x87 "not
 * authorized", 0x95 "packet too large") arrives as a PUBACK reason code instead of a
 * disconnect. A disconnect would publish our Last Will and show a false "gateway offline".
 *
 * Reconnects: esp-mqtt's fixed-interval auto-reconnect is disabled; after every disconnect
 * we wait an exponentially growing, jittered delay (ab_backoff) and call
 * esp_mqtt_client_reconnect(). A restored network resets the backoff.
 */
#include "mqtt_link.h"

#include <string.h>

#include "ab_topic.h"
#include "ab_util.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "mqtt_client.h"
#include "router.h"
#include "sdkconfig.h"

static const char *TAG = "mqtt";

static esp_mqtt_client_handle_t s_client;
static mq_config_t s_cfg;
static volatile bool s_connected;
static volatile bool s_net_up;
static bool s_started;
static ab_backoff_t s_backoff;
static esp_timer_handle_t s_reconnect_timer;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;

/** Arms the reconnect timer with the next backoff delay (no-op while the network is down). */
static void schedule_reconnect(void)
{
    if (!s_net_up) {
        return; /* mq_network_up(true) will trigger the next attempt */
    }
    taskENTER_CRITICAL(&s_lock);
    const uint32_t delay_ms = ab_backoff_next(&s_backoff, esp_random());
    taskEXIT_CRITICAL(&s_lock);
    (void)esp_timer_stop(s_reconnect_timer); /* ESP_ERR_INVALID_STATE if not running: fine */
    const esp_err_t err = esp_timer_start_once(s_reconnect_timer, (uint64_t)delay_ms * 1000u);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "reconnect timer: %s", esp_err_to_name(err));
    } else {
        ESP_LOGI(TAG, "reconnect in %lu ms", (unsigned long)delay_ms);
    }
}

/** Timer callback (esp_timer task): ask esp-mqtt to reconnect now. */
static void on_reconnect_timer(void *arg)
{
    (void)arg;
    if (!s_net_up || s_connected) {
        return;
    }
    if (!s_started) {
        const esp_err_t err = esp_mqtt_client_start(s_client);
        if (err == ESP_OK) {
            s_started = true;
        } else {
            ESP_LOGE(TAG, "start: %s", esp_err_to_name(err));
            schedule_reconnect();
        }
        return;
    }
    if (esp_mqtt_client_reconnect(s_client) != ESP_OK) {
        /* Client not in its wait state yet (still tearing down): try again later. */
        schedule_reconnect();
    }
}

/** esp-mqtt event handler (MQTT task). Translates events; never blocks. */
static void on_mqtt_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    (void)base;
    const esp_mqtt_event_handle_t e = data;
    mq_event_t ev = { 0 };
    switch ((esp_mqtt_event_id_t)id) {
    case MQTT_EVENT_CONNECTED: {
        s_connected = true;
        taskENTER_CRITICAL(&s_lock);
        ab_backoff_reset(&s_backoff);
        taskEXIT_CRITICAL(&s_lock);
        /* Clean session: (re)subscribe to our own command topics on every connect. */
        const int sid = esp_mqtt_client_subscribe_single(s_client, s_cfg.cmd_filter, 1);
        if (sid < 0) {
            ESP_LOGE(TAG, "subscribe failed; reconnecting");
            (void)esp_mqtt_client_disconnect(s_client);
            return;
        }
        ESP_LOGI(TAG, "connected");
        ev.type = MQ_EV_CONNECTED;
        break;
    }
    case MQTT_EVENT_DISCONNECTED:
        s_connected = false;
        ESP_LOGW(TAG, "disconnected");
        ev.type = MQ_EV_DISCONNECTED;
        schedule_reconnect();
        break;
    case MQTT_EVENT_SUBSCRIBED:
        /* MQTT 5 SUBACK reason codes: event->data holds them; >= 0x80 = refused. */
        if (e->data_len >= 1 && e->data != NULL && (uint8_t)e->data[0] >= 0x80u) {
            ESP_LOGE(TAG, "subscription refused (0x%02x); check IoT policy / broker ACL", (uint8_t)e->data[0]);
        }
        return;
    case MQTT_EVENT_PUBLISHED:
        ev.type = MQ_EV_PUBACK;
        ev.msg_id = e->msg_id;
        /* MQTT 5: esp-mqtt points `data` at the PUBACK reason code (absent = 0 = success). */
        ev.reason = (e->data_len >= 1 && e->data != NULL) ? (uint8_t)e->data[0] : 0u;
        if (ev.reason >= 0x80u) {
            ESP_LOGW(TAG, "publish %d rejected by broker (0x%02x)", e->msg_id, ev.reason);
        }
        break;
    case MQTT_EVENT_DELETED:
        ev.type = MQ_EV_DELETED;
        ev.msg_id = e->msg_id;
        break;
    case MQTT_EVENT_DATA:
        /* Commands are small; a fragmented message is either hostile or broken: drop it. */
        if (e->current_data_offset != 0 || e->data_len != e->total_data_len || e->topic == NULL ||
            e->topic_len <= 0 || e->data_len <= 0) {
            ESP_LOGW(TAG, "dropping fragmented/empty inbound message");
            return;
        }
        ev.type = MQ_EV_COMMAND;
        ev.topic = e->topic;
        ev.topic_len = (size_t)e->topic_len;
        ev.data = e->data;
        ev.data_len = (size_t)e->data_len;
        break;
    case MQTT_EVENT_ERROR:
        if (e->error_handle != NULL) {
            const esp_mqtt_error_codes_t *er = e->error_handle;
            if (er->error_type == MQTT_ERROR_TYPE_TCP_TRANSPORT) {
                /* Log codes only (they contain no secrets). */
                ESP_LOGW(TAG, "transport error: tls=0x%x stack=0x%x verify=0x%x errno=%d",
                         (unsigned)er->esp_tls_last_esp_err, (unsigned)er->esp_tls_stack_err,
                         (unsigned)er->esp_tls_cert_verify_flags, er->esp_transport_sock_errno);
            } else if (er->error_type == MQTT_ERROR_TYPE_CONNECTION_REFUSED) {
                ESP_LOGW(TAG, "connection refused: %d", (int)er->connect_return_code);
            }
        }
        return;
    default:
        return;
    }
    if (s_cfg.on_event != NULL) {
        s_cfg.on_event(&ev);
    }
}

esp_err_t mq_init(const mq_config_t *cfg)
{
    if (cfg == NULL || cfg->uri == NULL || strncmp(cfg->uri, "mqtts://", 8) != 0 || cfg->client_cert == NULL ||
        cfg->client_key == NULL || cfg->ca_cert == NULL || !ab_id_valid_cstr(cfg->gateway_id) ||
        cfg->lwt_topic == NULL || cfg->lwt_payload == NULL || cfg->cmd_filter == NULL) {
        /* TLS is mandatory: plain mqtt:// or ws:// are refused outright. */
        return ESP_ERR_INVALID_ARG;
    }
    s_cfg = *cfg;
    ab_backoff_init(&s_backoff, CONFIG_AB_RECONNECT_BASE_MS, CONFIG_AB_RECONNECT_MAX_MS);

    const esp_timer_create_args_t targs = { .callback = on_reconnect_timer, .name = "mq_reconn" };
    esp_err_t err = esp_timer_create(&targs, &s_reconnect_timer);
    if (err != ESP_OK) {
        return err;
    }

    esp_mqtt_client_config_t mc = { 0 };
    mc.broker.address.uri = cfg->uri;
    /* Server authentication: ONLY the pinned CA (no global store, no bundle), CN/SAN checked. */
    mc.broker.verification.certificate = cfg->ca_cert;
    mc.broker.verification.skip_cert_common_name_check = false;
    mc.broker.verification.use_global_ca_store = false;
    mc.broker.verification.crt_bundle_attach = NULL;
    /* Client authentication: X.509 cert + key (mutual TLS). Client ID = Thing name. */
    mc.credentials.client_id = cfg->gateway_id;
    mc.credentials.authentication.certificate = cfg->client_cert;
    mc.credentials.authentication.key = cfg->client_key;
    mc.session.protocol_ver = MQTT_PROTOCOL_V_5;
    mc.session.keepalive = CONFIG_AB_MQTT_KEEPALIVE_S;
    mc.session.disable_clean_session = false;
    /* Last Will: retained `online:false` on our status topic (ADR-0010). */
    mc.session.last_will.topic = cfg->lwt_topic;
    mc.session.last_will.msg = cfg->lwt_payload;
    mc.session.last_will.msg_len = (int)strlen(cfg->lwt_payload);
    mc.session.last_will.qos = 1;
    mc.session.last_will.retain = 1;
    mc.network.disable_auto_reconnect = true; /* our own backoff + jitter instead */
    mc.network.timeout_ms = 10000;
    mc.buffer.size = 2048;     /* inbound: commands are <= 1 KiB */
    mc.buffer.out_size = 4096; /* larger payloads are sent in fragments from the outbox */
    mc.outbox.limit = 192u * 1024u;
    mc.task.stack_size = 6144;

    s_client = esp_mqtt_client_init(&mc);
    if (s_client == NULL) {
        return ESP_FAIL;
    }
    err = esp_mqtt_client_register_event(s_client, (esp_mqtt_event_id_t)ESP_EVENT_ANY_ID, on_mqtt_event, NULL);
    if (err != ESP_OK) {
        return err;
    }
    return ESP_OK;
}

void mq_network_up(bool up)
{
    s_net_up = up;
    if (!up) {
        (void)esp_timer_stop(s_reconnect_timer);
        return;
    }
    taskENTER_CRITICAL(&s_lock);
    ab_backoff_reset(&s_backoff);
    taskEXIT_CRITICAL(&s_lock);
    if (!s_connected) {
        (void)esp_timer_stop(s_reconnect_timer);
        /* Small jittered delay even on network-up, so a fleet does not reconnect in lockstep. */
        const esp_err_t err = esp_timer_start_once(s_reconnect_timer, (uint64_t)(50u + esp_random() % 950u) * 1000u);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "reconnect timer: %s", esp_err_to_name(err));
        }
    }
}

bool mq_connected(void)
{
    return s_connected;
}

int mq_publish(const char *topic, const char *payload, size_t len, int qos, bool retain)
{
    if (!s_connected || topic == NULL || payload == NULL || len == 0u) {
        return -1;
    }
    /* Pre-send checks (team decision 2026-10-28): only our own uplink topics, never `cmd`,
     * never another gateway, never more than MAX_WIRE_PAYLOAD_BYTES. A broker would reject
     * these anyway, but checking here means a bug can't cost us the session. */
    if (len > RT_MAX_WIRE_PAYLOAD || !ab_topic_uplink_allowed(topic, strlen(topic), s_cfg.gateway_id)) {
        ESP_LOGE(TAG, "pre-send check refused a publish (len %u)", (unsigned)len);
        return -1;
    }
    const int id = esp_mqtt_client_enqueue(s_client, topic, payload, (int)len, qos, retain ? 1 : 0, true);
    return id;
}

int mq_outbox_bytes(void)
{
    return s_client == NULL ? 0 : esp_mqtt_client_get_outbox_size(s_client);
}
