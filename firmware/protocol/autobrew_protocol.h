/*
 * autobrew_protocol.h - AutoBrew BLE on-air protocol, version 1.
 *
 * Shared, header-only codec for the nRF52840 node (Zephyr / NCS) and the ESP32-S3
 * gateway (ESP-IDF / NimBLE). Pure C11, no allocation, no OS dependencies.
 *
 * Normative spec: firmware/protocol/README.md (GATT layout, frame tables, MTU math,
 * sequence/replay rules). Encoding decision: docs/decisions/ADR-0002-on-air-encoding.md.
 * Code tables (kinds, units, faults, command types, reasons) MUST match the TypeScript
 * catalog in shared/src; shared/test/catalog-sync.test.ts parses this file to enforce it.
 *
 * Encoding rules:
 *  - Little-endian, fixed layouts, serialized FIELD BY FIELD with the ab_w_* / ab_r_*
 *    helpers. We never memcpy() a C struct onto the wire: struct padding and alignment
 *    differ between Cortex-M4 and Xtensa compilers (SEI CERT C EXP42-C / DCL39-C).
 *  - Measured values and rule thresholds travel as int32 TEN-THOUSANDTHS of the kind's
 *    canonical unit (ADR-0002 rev. 2): 20.125 degC -> 201250, 1.0123 SG -> 10123.
 *    Every catalog bound satisfies |bound| * 10^4 < 2^31.
 *  - Monitor-only (ADR-0007): outputs are indicators (LED, RGB LED, buzzer, display) and
 *    rules are alert rules ("indicator on while a reading is outside its band").
 *  - Every decoder checks the header, every count against its maximum, every enum
 *    against its table, every range, and that the frame length is EXACT. A frame that
 *    fails any check is rejected as a whole (never partially applied).
 *  - Code tables are append-only: never renumber or reuse a code.
 */
#ifndef AUTOBREW_PROTOCOL_H
#define AUTOBREW_PROTOCOL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ------------------------------------------------------------------------------------ */
/* Versions, limits, MTU                                                                */
/* ------------------------------------------------------------------------------------ */

/** On-air protocol version carried in byte 0 of every frame. */
#define AB_PROTO_VERSION 1u

/** Capacity limits; mirror MAX_CHANNELS / MAX_OUTPUTS / MAX_RULES in shared/. */
#define AB_MAX_CHANNELS 8u
#define AB_MAX_OUTPUTS  4u
#define AB_MAX_RULES    AB_MAX_OUTPUTS

/** Fixed-point scale for values on air: int32 ten-thousandths (0.0001 resolution). */
#define AB_VALUE_SCALE 10000
/** Largest |value| on air (= 200 000 canonical units); mirrors VALUE_ABS_MAX in shared/. */
#define AB_VALUE_ABS_MAX_E4 2000000000

/* Frame sizes (bytes). See README.md "Frame layouts" for the field tables. */
#define AB_HDR_LEN             4u
#define AB_CHANNEL_REC_LEN     8u
#define AB_OUTPUT_REC_LEN      4u
#define AB_RULE_REC_LEN        16u
#define AB_CAP_REC_LEN         4u
#define AB_TELEMETRY_FIXED_LEN 24u
#define AB_STATE_FIXED_LEN     28u
#define AB_CAPS_FIXED_LEN      16u
#define AB_CMD_FIXED_LEN       40u
#define AB_ACK_FIXED_LEN       40u

#define AB_TELEMETRY_MAX_LEN (AB_TELEMETRY_FIXED_LEN + AB_MAX_CHANNELS * AB_CHANNEL_REC_LEN + AB_MAX_OUTPUTS * AB_OUTPUT_REC_LEN) /* 104 */
#define AB_STATE_MAX_LEN     (AB_STATE_FIXED_LEN + AB_MAX_OUTPUTS * AB_OUTPUT_REC_LEN + AB_MAX_RULES * AB_RULE_REC_LEN)         /* 108 */
#define AB_CAPS_MAX_LEN      (AB_CAPS_FIXED_LEN + (AB_MAX_CHANNELS + AB_MAX_OUTPUTS) * AB_CAP_REC_LEN)                        /* 64 */
#define AB_CMD_MAX_LEN       (AB_CMD_FIXED_LEN + AB_RULE_REC_LEN)                                                             /* 56 */
#define AB_ACK_MAX_LEN       (AB_ACK_FIXED_LEN + AB_MAX_OUTPUTS * AB_OUTPUT_REC_LEN + AB_MAX_RULES * AB_RULE_REC_LEN)         /* 120 */

/** Largest frame of any type. */
#define AB_FRAME_MAX_LEN AB_ACK_MAX_LEN

/*
 * MTU math: a notification carries at most (ATT_MTU - 3) bytes. The largest frame is
 * 120 bytes, so the link needs ATT_MTU >= 123. Both sides request 247 (the largest MTU
 * whose ATT PDU + 4-byte L2CAP header fits one 251-byte LE Data Length Extension PDU).
 * If the negotiated MTU is below AB_ATT_MTU_MIN the gateway disconnects: frames are
 * never fragmented or truncated.
 */
#define AB_ATT_MTU_MIN       (AB_FRAME_MAX_LEN + 3u) /* 123 */
#define AB_ATT_MTU_PREFERRED 247u

/** Command TTL bounds on air (milliseconds); mirror COMMAND_TTL_* in shared/. */
#define AB_CMD_TTL_MAX_MS 300000u

/** Telemetry interval bounds (seconds). */
#define AB_REPORT_INTERVAL_MIN_S 5u
#define AB_REPORT_INTERVAL_MAX_S 3600u

/** Alert-rule hysteresis bounds (ten-thousandths); mirror RULE_HYSTERESIS_* in shared/. */
#define AB_RULE_HYST_MIN_E4 1
#define AB_RULE_HYST_MAX_E4 10000000

/* ------------------------------------------------------------------------------------ */
/* Pairing (ADR-0006 rev. 2)                                                            */
/* ------------------------------------------------------------------------------------ */
/*
 * A node is PAIRABLE only while a pairing window is open:
 *  - boot window: an UNBONDED node opens it for AB_PAIRING_BOOT_WINDOW_S after every
 *    power-on/reset (the button-less physical path: plug it in, then pair from the web app);
 *  - optional button: a node that has one may open the same window on a long press.
 * During the window it advertises AB_ADV_FLAG_PAIRABLE and accepts LESC passkey entry with
 * its static label passkey (IO capability DisplayOnly). The window closes on the first
 * successful bond or after AB_PAIRING_MAX_FAILURES failed attempts (then pairing is locked
 * until the next boot), which defeats online guessing of the static passkey.
 * The GATEWAY opens its own window when the cloud sends `startPairing` (MQTT only, never on
 * air): it scans for this node's UID with the pairable flag and bonds using the passkey the
 * owner typed into the web app (IO capability KeyboardOnly).
 */
#define AB_PAIRING_BOOT_WINDOW_S  120u
#define AB_PAIRING_MAX_FAILURES   3u
#define AB_PASSKEY_MAX            999999u
/* Manufacturer-specific advertising data: company u16 · adv_ver u8 · flags u8 · node_uid u64. */
#define AB_ADV_COMPANY_ID         0xFFFFu /* Bluetooth SIG "testing" ID until a company ID is assigned */
#define AB_ADV_VERSION            1u
#define AB_ADV_FLAG_PAIRABLE      0x01u
#define AB_ADV_MFG_LEN            12u

/* ------------------------------------------------------------------------------------ */
/* GATT UUIDs                                                                           */
/* ------------------------------------------------------------------------------------ */
/*
 * Base UUID 52d9xxxx-85b6-4b0a-b224-d22007e9ff01 (randomly generated, v4). The 16-bit
 * `xxxx` selects the attribute. AB_UUID128_LE() yields the 16 bytes in little-endian
 * order, the form expected by both Zephyr BT_UUID_INIT_128() and NimBLE BLE_UUID128_INIT().
 */
#define AB_UUID16_SERVICE   0x0001u
#define AB_UUID16_CAPS      0x0002u /* read                     -> caps frame      */
#define AB_UUID16_TELEMETRY 0x0003u /* notify                   -> telemetry frame */
#define AB_UUID16_STATE     0x0004u /* read + notify            -> state frame     */
#define AB_UUID16_COMMAND   0x0005u /* write with response      <- command frame   */
#define AB_UUID16_ACK       0x0006u /* notify                   -> ack frame       */

#define AB_UUID128_LE(short16)                                                              \
    0x01, 0xff, 0xe9, 0x07, 0x20, 0xd2, 0x24, 0xb2, 0x0a, 0x4b, 0xb6, 0x85,                 \
        (uint8_t)((short16) & 0xffu), (uint8_t)(((short16) >> 8) & 0xffu), 0xd9, 0x52

/** Canonical string form, for logs and docs. */
#define AB_UUID_STR_SERVICE "52d90001-85b6-4b0a-b224-d22007e9ff01"

/* ------------------------------------------------------------------------------------ */
/* Identity                                                                             */
/* ------------------------------------------------------------------------------------ */

/**
 * Node ID string = "n-" + 16 lower-case hex digits of the 64-bit hardware UID
 * (nRF52840 FICR DEVICEID[1]:DEVICEID[0]). Use with snprintf(buf, AB_NODE_ID_STR_LEN,
 * AB_NODE_ID_FMT, (unsigned long long)uid). Must match nodeIdFromUid() in shared/.
 */
#define AB_NODE_ID_FMT     "n-%016llx"
#define AB_NODE_ID_STR_LEN 19u /* 18 chars + NUL */

/* ------------------------------------------------------------------------------------ */
/* Code tables (X-macros: X(IDENT, code, "wire-name", ...)). Append-only.               */
/* ------------------------------------------------------------------------------------ */

#define AB_MSG_TYPE_TABLE(X) \
    X(TELEMETRY, 1, "telemetry") \
    X(STATE, 2, "state") \
    X(CAPS, 3, "caps") \
    X(CMD, 4, "cmd") \
    X(ACK, 5, "ack")

#define AB_UNIT_TABLE(X) \
    X(DIMENSIONLESS, 0, "1") \
    X(DEGC, 1, "degC") \
    X(PERCENT_RH, 2, "%RH") \
    X(HPA, 3, "hPa") \
    X(KPA, 4, "kPa") \
    X(SG, 5, "SG") \
    X(PPM, 6, "ppm") \
    X(PER_MINUTE, 7, "1/min") \
    X(PH, 8, "pH") \
    X(LUX, 9, "lx") \
    X(VOLT, 10, "V")

/* X(IDENT, code, "name", unit, min_e4, max_e4) - plausible range in ten-thousandths, inclusive. */
#define AB_CHANNEL_KIND_TABLE(X) \
    X(TEMPERATURE, 1, "temperature", AB_UNIT_DEGC, -400000, 1500000) \
    X(HUMIDITY, 2, "humidity", AB_UNIT_PERCENT_RH, 0, 1000000) \
    X(PRESSURE, 3, "pressure", AB_UNIT_HPA, 3000000, 12000000) \
    X(VESSEL_PRESSURE, 4, "vessel_pressure", AB_UNIT_KPA, -1000000, 6000000) \
    X(SPECIFIC_GRAVITY, 5, "specific_gravity", AB_UNIT_SG, 9500, 12000) \
    X(CO2, 6, "co2", AB_UNIT_PPM, 0, 1000000000) \
    X(AIRLOCK_ACTIVITY, 7, "airlock_activity", AB_UNIT_PER_MINUTE, 0, 10000000) \
    X(PH, 8, "ph", AB_UNIT_PH, 0, 140000) \
    X(LIGHT, 9, "light", AB_UNIT_LUX, 0, 2000000000) \
    X(VOLTAGE, 10, "voltage", AB_UNIT_VOLT, 0, 600000) \
    X(GENERIC, 11, "generic", AB_UNIT_DIMENSIONLESS, -2000000000, 2000000000)

/*
 * X(IDENT, code, "name", supports_level) - INDICATORS ONLY (ADR-0007, monitor-only).
 * Retired codes, never reuse: 2 relay, 3 heater, 4 cooler, 5 fan, 6 pump, 7 valve, 9 generic.
 */
#define AB_OUTPUT_KIND_TABLE(X) \
    X(LED, 1, "led", 1) \
    X(BUZZER, 8, "buzzer", 0) \
    X(RGB_LED, 10, "rgb_led", 1) \
    X(DISPLAY, 11, "display", 1)

#define AB_MODE_TABLE(X) \
    X(AUTO, 0, "auto") \
    X(MANUAL, 1, "manual")

/* Fault flags: code = bit index in the u16 `faults` field. Bit 2 (interlock_tripped) retired. */
#define AB_FAULT_TABLE(X) \
    X(SENSOR_FAULT, 0, "sensor_fault") \
    X(SENSOR_OUT_OF_RANGE, 1, "sensor_out_of_range") \
    X(OUTPUT_FAULT, 3, "output_fault") \
    X(LINK_LOSS_FALLBACK, 4, "link_loss_fallback") \
    X(LOW_BATTERY, 5, "low_battery") \
    X(WATCHDOG_RESET, 6, "watchdog_reset") \
    X(CONFIG_INVALID, 7, "config_invalid")

#define AB_CMD_TYPE_TABLE(X) \
    X(SET_MODE, 1, "setMode") \
    X(SET_OUTPUT, 2, "setOutput") \
    X(SET_RULE, 3, "setRule") \
    X(SET_REPORT_INTERVAL, 4, "setReportInterval") \
    X(IDENTIFY, 5, "identify") \
    X(REQUEST_STATE, 6, "requestState") \
    X(START_PAIRING, 7, "startPairing")
/* START_PAIRING is gateway-executed and NEVER sent on air: ab_cmd_decode() reports it as
 * AB_REASON_UNSUPPORTED and ab_cmd_encode() refuses it. The gateway needs the name/code
 * only to parse the MQTT command. */

/* Reject reasons; 0 (AB_OK) means "no error". Code 7 (safety_interlock) retired by ADR-0007. */
#define AB_REASON_TABLE(X) \
    X(INVALID, 1, "invalid") \
    X(UNSUPPORTED, 2, "unsupported") \
    X(OUT_OF_RANGE, 3, "out_of_range") \
    X(REPLAY, 4, "replay") \
    X(EXPIRED, 5, "expired") \
    X(WRONG_MODE, 6, "wrong_mode") \
    X(WRONG_TARGET, 8, "wrong_target") \
    X(BUSY, 9, "busy") \
    X(NODE_UNREACHABLE, 10, "node_unreachable") \
    X(INTERNAL, 11, "internal") \
    X(PAIRING_FAILED, 12, "pairing_failed")

#define AB_CHANNEL_STATUS_TABLE(X) \
    X(OK, 0, "ok") \
    X(FAULT, 1, "fault")

#define AB_OUTPUT_STATE_TABLE(X) \
    X(OFF, 0, "off") \
    X(ON, 1, "on")

/* Alert-rule trigger (ADR-0007); mirrors RULE_TRIGGERS in shared/. */
#define AB_TRIGGER_TABLE(X) \
    X(ABOVE, 0, "above") \
    X(BELOW, 1, "below") \
    X(OUTSIDE, 2, "outside")

#define AB_ACK_RESULT_TABLE(X) \
    X(APPLIED, 0, "applied") \
    X(REJECTED, 1, "rejected")

/* ---- enums generated from the tables ---- */
#define AB_X_MSG(id, code, name) AB_MSG_##id = (code),
#define AB_X_UNIT(id, code, name) AB_UNIT_##id = (code),
#define AB_X_KIND(id, code, name, unit, lo, hi) AB_KIND_##id = (code),
#define AB_X_OUT(id, code, name, lvl) AB_OUT_##id = (code),
#define AB_X_MODE(id, code, name) AB_MODE_##id = (code),
#define AB_X_FAULT(id, code, name) AB_FAULT_BIT_##id = (code),
#define AB_X_CMD(id, code, name) AB_CMD_##id = (code),
#define AB_X_REASON(id, code, name) AB_REASON_##id = (code),
#define AB_X_CHST(id, code, name) AB_CH_##id = (code),
#define AB_X_OUTST(id, code, name) AB_OUTPUT_##id = (code),
#define AB_X_TRIG(id, code, name) AB_TRIGGER_##id = (code),
#define AB_X_RES(id, code, name) AB_RESULT_##id = (code),

enum ab_msg_type { AB_MSG_TYPE_TABLE(AB_X_MSG) };
enum ab_unit { AB_UNIT_TABLE(AB_X_UNIT) };
enum ab_channel_kind { AB_CHANNEL_KIND_TABLE(AB_X_KIND) };
enum ab_output_kind { AB_OUTPUT_KIND_TABLE(AB_X_OUT) };
enum ab_mode { AB_MODE_TABLE(AB_X_MODE) };
enum ab_fault_bit { AB_FAULT_TABLE(AB_X_FAULT) };
enum ab_cmd_type { AB_CMD_TYPE_TABLE(AB_X_CMD) };
enum ab_reason { AB_OK = 0, AB_REASON_TABLE(AB_X_REASON) };
enum ab_channel_status { AB_CHANNEL_STATUS_TABLE(AB_X_CHST) };
enum ab_output_state { AB_OUTPUT_STATE_TABLE(AB_X_OUTST) };
enum ab_trigger { AB_TRIGGER_TABLE(AB_X_TRIG) };
enum ab_ack_result { AB_ACK_RESULT_TABLE(AB_X_RES) };

/** Bit mask of all defined fault bits (undefined bits must be zero on the wire). */
#define AB_X_FAULT_MASK(id, code, name) | (1u << (code))
#define AB_FAULT_MASK_ALL ((uint16_t)(0u AB_FAULT_TABLE(AB_X_FAULT_MASK)))

/* ------------------------------------------------------------------------------------ */
/* Decoded (host-order) structures. These are NOT wire layouts.                         */
/* ------------------------------------------------------------------------------------ */

struct ab_channel {
    uint8_t ch;          /* 0..AB_MAX_CHANNELS-1 */
    uint8_t kind;        /* enum ab_channel_kind */
    uint8_t unit;        /* enum ab_unit; must equal the kind's canonical unit */
    uint8_t status;   /* enum ab_channel_status */
    int32_t value_e4; /* ten-thousandths of the canonical unit; 0 when status == FAULT */
};

struct ab_output {
    uint8_t id;    /* 0..AB_MAX_OUTPUTS-1 */
    uint8_t kind;  /* enum ab_output_kind */
    uint8_t state; /* enum ab_output_state */
    uint8_t level; /* 0 = no level; 1..100 % only if kind supports level and state == ON */
};

/**
 * Alert rule (ADR-0007): drive indicator `output` while channel `ch` is outside its band.
 * Semantics: ab_rule_eval() below == evaluateRule() in shared/src/device/rules.ts.
 * The threshold a trigger does not use must be 0 (JSON `null`): ABOVE uses only high_e4,
 * BELOW only low_e4, OUTSIDE both (with high - low > 2 * hysteresis).
 */
struct ab_rule {
    uint8_t output;
    uint8_t ch;
    uint8_t trigger; /* enum ab_trigger */
    uint8_t enabled; /* 0 or 1 */
    int32_t low_e4;
    int32_t high_e4;
    int32_t hysteresis_e4; /* AB_RULE_HYST_MIN_E4..AB_RULE_HYST_MAX_E4 */
};

struct ab_channel_cap {
    uint8_t ch, kind, unit;
};
struct ab_output_cap {
    uint8_t id, kind;
};

/** Telemetry characteristic (notify), node -> gateway, every report interval. */
struct ab_telemetry {
    uint64_t node_uid;
    uint32_t seq;           /* frame counter, wraps, resets on reboot */
    uint16_t sample_age_ms; /* time between sampling and notify; gateway ts = rx - age */
    uint16_t faults;        /* AB_FAULT_BIT_* flags */
    uint8_t mode;
    uint8_t n_channels; /* 1..AB_MAX_CHANNELS */
    uint8_t n_outputs;  /* 0..AB_MAX_OUTPUTS */
    struct ab_channel channels[AB_MAX_CHANNELS];
    struct ab_output outputs[AB_MAX_OUTPUTS];
};

/** State characteristic (read + notify): control state + config. */
struct ab_state {
    uint64_t node_uid;
    uint32_t cmd_seq; /* last accepted command seq, 0 = none */
    uint16_t faults;
    uint16_t report_interval_s;
    uint8_t mode;
    uint8_t n_outputs;
    uint8_t n_rules;
    uint8_t fw_major, fw_minor, fw_patch;
    struct ab_output outputs[AB_MAX_OUTPUTS];
    struct ab_rule rules[AB_MAX_RULES];
};

/** Capabilities characteristic (read): what the node can measure and drive. */
struct ab_caps {
    uint64_t node_uid;
    uint8_t n_channels; /* 1..AB_MAX_CHANNELS */
    uint8_t n_outputs;  /* 0..AB_MAX_OUTPUTS */
    struct ab_channel_cap channels[AB_MAX_CHANNELS];
    struct ab_output_cap outputs[AB_MAX_OUTPUTS];
};

/** Command characteristic (write with response), gateway -> node. */
struct ab_cmd {
    uint64_t target_uid; /* node must reject if != its own UID (AB_REASON_WRONG_TARGET) */
    uint8_t cmd_id[16];  /* cloud cmdId UUID, raw bytes in RFC 9562 order */
    uint32_t seq;        /* per-node, strictly increasing, >= 1 */
    uint32_t ttl_ms;     /* remaining lifetime computed by the gateway at forward time */
    uint8_t type;        /* enum ab_cmd_type */
    union {
        struct { uint8_t mode; } set_mode;
        struct { uint8_t output, state, level; } set_output;
        struct ab_rule set_rule;
        struct { uint16_t interval_s; } set_report_interval;
        struct { uint8_t duration_s; } identify;
    } p;
};

/** Ack characteristic (notify), node -> gateway; always carries reported state. */
struct ab_ack {
    uint64_t node_uid;
    uint8_t cmd_id[16];
    uint32_t seq;
    uint8_t result; /* enum ab_ack_result */
    uint8_t reason; /* AB_OK when applied, else enum ab_reason */
    uint16_t faults;
    uint8_t mode;
    uint8_t n_outputs;
    uint8_t n_rules;
    struct ab_output outputs[AB_MAX_OUTPUTS];
    struct ab_rule rules[AB_MAX_RULES];
};

/* ------------------------------------------------------------------------------------ */
/* Table lookups                                                                        */
/* ------------------------------------------------------------------------------------ */

/* Name-lookup case generators, one per table arity (C11 has no empty __VA_ARGS__). */
#define AB_X_NAME3(id, code, name) case (code): return (name);
#define AB_X_NAME4(id, code, name, a) case (code): return (name);
#define AB_X_NAME6(id, code, name, a, b, c) case (code): return (name);

/** Wire name of a channel kind, or NULL if the code is unknown. */
static inline const char *ab_channel_kind_name(uint8_t code)
{
    switch (code) { AB_CHANNEL_KIND_TABLE(AB_X_NAME6) default: return NULL; }
}
/** Wire name of a unit, or NULL. */
static inline const char *ab_unit_name(uint8_t code)
{
    switch (code) { AB_UNIT_TABLE(AB_X_NAME3) default: return NULL; }
}
/** Wire name of an output kind, or NULL. */
static inline const char *ab_output_kind_name(uint8_t code)
{
    switch (code) { AB_OUTPUT_KIND_TABLE(AB_X_NAME4) default: return NULL; }
}
/** Wire name of a mode, or NULL. */
static inline const char *ab_mode_name(uint8_t code)
{
    switch (code) { AB_MODE_TABLE(AB_X_NAME3) default: return NULL; }
}
/** Wire name of a fault bit index, or NULL. */
static inline const char *ab_fault_name(uint8_t bit)
{
    switch (bit) { AB_FAULT_TABLE(AB_X_NAME3) default: return NULL; }
}
/** Wire name of a command type, or NULL. */
static inline const char *ab_cmd_type_name(uint8_t code)
{
    switch (code) { AB_CMD_TYPE_TABLE(AB_X_NAME3) default: return NULL; }
}
/** Wire name of a reject reason, or NULL (also for AB_OK). */
static inline const char *ab_reason_name(uint8_t code)
{
    switch (code) { AB_REASON_TABLE(AB_X_NAME3) default: return NULL; }
}

/** Range + canonical unit of a channel kind. Returns false for unknown kinds. */
static inline bool ab_channel_kind_info(uint8_t kind, uint8_t *unit, int32_t *min_e4, int32_t *max_e4)
{
    switch (kind) {
#define AB_X_KIND_INFO(id, code, name, u, lo, hi) \
    case (code): *unit = (uint8_t)(u); *min_e4 = (lo); *max_e4 = (hi); return true;
        AB_CHANNEL_KIND_TABLE(AB_X_KIND_INFO)
#undef AB_X_KIND_INFO
    default:
        return false;
    }
}

/** Whether an output kind exists; `*supports_level` receives its level capability. */
static inline bool ab_output_kind_info(uint8_t kind, bool *supports_level)
{
    switch (kind) {
#define AB_X_OUT_INFO(id, code, name, lvl) case (code): *supports_level = ((lvl) != 0); return true;
        AB_OUTPUT_KIND_TABLE(AB_X_OUT_INFO)
#undef AB_X_OUT_INFO
    default:
        return false;
    }
}

/* ------------------------------------------------------------------------------------ */
/* Little-endian cursor helpers (bounds-checked; errors are sticky)                     */
/* ------------------------------------------------------------------------------------ */

struct ab_wr { uint8_t *buf; size_t cap; size_t len; bool err; };
struct ab_rd { const uint8_t *buf; size_t len; size_t off; bool err; };

static inline void ab_w_u8(struct ab_wr *w, uint8_t v)
{
    if (w->err || w->len >= w->cap) { w->err = true; return; }
    w->buf[w->len++] = v;
}
static inline void ab_w_u16(struct ab_wr *w, uint16_t v)
{
    ab_w_u8(w, (uint8_t)(v & 0xffu));
    ab_w_u8(w, (uint8_t)(v >> 8));
}
static inline void ab_w_u32(struct ab_wr *w, uint32_t v)
{
    ab_w_u16(w, (uint16_t)(v & 0xffffu));
    ab_w_u16(w, (uint16_t)(v >> 16));
}
static inline void ab_w_u64(struct ab_wr *w, uint64_t v)
{
    ab_w_u32(w, (uint32_t)(v & 0xffffffffu));
    ab_w_u32(w, (uint32_t)(v >> 32));
}
/* Signed -> unsigned conversion is well defined (modulo 2^32): two's complement on air. */
static inline void ab_w_i32(struct ab_wr *w, int32_t v) { ab_w_u32(w, (uint32_t)v); }
static inline void ab_w_bytes(struct ab_wr *w, const uint8_t *p, size_t n)
{
    for (size_t i = 0; i < n; i++) { ab_w_u8(w, p[i]); }
}

static inline uint8_t ab_r_u8(struct ab_rd *r)
{
    if (r->err || r->off >= r->len) { r->err = true; return 0; }
    return r->buf[r->off++];
}
static inline uint16_t ab_r_u16(struct ab_rd *r)
{
    uint16_t lo = ab_r_u8(r);
    uint16_t hi = ab_r_u8(r);
    return (uint16_t)(lo | (uint16_t)(hi << 8));
}
static inline uint32_t ab_r_u32(struct ab_rd *r)
{
    uint32_t lo = ab_r_u16(r);
    uint32_t hi = ab_r_u16(r);
    return lo | (hi << 16);
}
static inline uint64_t ab_r_u64(struct ab_rd *r)
{
    uint64_t lo = ab_r_u32(r);
    uint64_t hi = ab_r_u32(r);
    return lo | (hi << 32);
}
/* Unsigned -> signed without implementation-defined conversion (CERT INT31-C). */
static inline int32_t ab_r_i32(struct ab_rd *r)
{
    uint32_t u = ab_r_u32(r);
    if (u <= (uint32_t)INT32_MAX) { return (int32_t)u; }
    return -(int32_t)(~u) - 1;
}
static inline void ab_r_bytes(struct ab_rd *r, uint8_t *p, size_t n)
{
    for (size_t i = 0; i < n; i++) { p[i] = ab_r_u8(r); }
}

/** Writes the 4-byte frame header: version, message type, flags (0), reserved (0). */
static inline void ab_w_hdr(struct ab_wr *w, uint8_t msg_type)
{
    ab_w_u8(w, (uint8_t)AB_PROTO_VERSION);
    ab_w_u8(w, msg_type);
    ab_w_u8(w, 0u);
    ab_w_u8(w, 0u);
}
/** Reads and checks the header. Unknown version/type or non-zero reserved bits -> false. */
static inline bool ab_r_hdr(struct ab_rd *r, uint8_t msg_type)
{
    uint8_t ver = ab_r_u8(r), type = ab_r_u8(r), flags = ab_r_u8(r), rsvd = ab_r_u8(r);
    return !r->err && ver == AB_PROTO_VERSION && type == msg_type && flags == 0u && rsvd == 0u;
}
/** True when the reader consumed the buffer exactly, with no error. */
static inline bool ab_r_done(const struct ab_rd *r) { return !r->err && r->off == r->len; }

/* ------------------------------------------------------------------------------------ */
/* Record validation (structural, state-independent)                                    */
/* ------------------------------------------------------------------------------------ */

/** Channel: known kind, canonical unit, ok-values within range, fault-values zero. */
static inline bool ab_channel_valid(const struct ab_channel *c)
{
    uint8_t unit;
    int32_t lo, hi;
    if (c->ch >= AB_MAX_CHANNELS || !ab_channel_kind_info(c->kind, &unit, &lo, &hi)) { return false; }
    if (c->unit != unit) { return false; }
    if (c->status == AB_CH_OK) { return c->value_e4 >= lo && c->value_e4 <= hi; }
    return c->status == AB_CH_FAULT && c->value_e4 == 0;
}

/** Output: known kind; level only for level-capable kinds, only while on, 1..100. */
static inline bool ab_output_valid(const struct ab_output *o)
{
    bool lvl;
    if (o->id >= AB_MAX_OUTPUTS || !ab_output_kind_info(o->kind, &lvl)) { return false; }
    if (o->state != AB_OUTPUT_OFF && o->state != AB_OUTPUT_ON) { return false; }
    if (o->level == 0u) { return true; }
    return lvl && o->state == AB_OUTPUT_ON && o->level <= 100u;
}

/** True if a threshold lies within +-AB_VALUE_ABS_MAX_E4. */
static inline bool ab_threshold_valid(int32_t v) { return v >= -AB_VALUE_ABS_MAX_E4 && v <= AB_VALUE_ABS_MAX_E4; }

/**
 * Rule: indices in range, known trigger, 0/1 flag, hysteresis bounds, the thresholds the
 * trigger uses within range, the unused one exactly 0, and for OUTSIDE a non-empty clear
 * band (high - low > 2 * hysteresis, computed in 64 bits: the span can exceed INT32_MAX).
 */
static inline bool ab_rule_valid(const struct ab_rule *ru)
{
    if (ru->output >= AB_MAX_OUTPUTS || ru->ch >= AB_MAX_CHANNELS || ru->enabled > 1u ||
        ru->hysteresis_e4 < AB_RULE_HYST_MIN_E4 || ru->hysteresis_e4 > AB_RULE_HYST_MAX_E4 ||
        !ab_threshold_valid(ru->low_e4) || !ab_threshold_valid(ru->high_e4)) {
        return false;
    }
    switch (ru->trigger) {
    case AB_TRIGGER_ABOVE: return ru->low_e4 == 0;
    case AB_TRIGGER_BELOW: return ru->high_e4 == 0;
    case AB_TRIGGER_OUTSIDE:
        return (int64_t)ru->high_e4 - (int64_t)ru->low_e4 > 2 * (int64_t)ru->hysteresis_e4;
    default: return false;
    }
}

/**
 * Evaluates one alert rule for one reading; returns the indicator's next state
 * (AB_OUTPUT_ON / AB_OUTPUT_OFF). MUST stay identical to evaluateRule() in
 * shared/src/device/rules.ts (both are tested against the same vectors). The node calls it
 * in AUTO mode only, once per sample, for every enabled rule:
 *  - disabled rule                            -> OFF
 *  - channel missing (NULL) or faulted        -> ON  (fail-loud: no silent "all fine")
 *  - trigger condition holds                  -> ON
 *      ABOVE: v > high   BELOW: v < low   OUTSIDE: v < low || v > high
 *  - back inside the band by >= hysteresis    -> OFF
 *      ABOVE: v <= high - h   BELOW: v >= low + h   OUTSIDE: both
 *  - otherwise (inside the hysteresis margin) -> unchanged `current` (no flicker)
 * Arithmetic is done in int64 so `high - h` / `low + h` cannot overflow.
 * `ru` must have passed ab_rule_valid().
 */
static inline uint8_t ab_rule_eval(const struct ab_rule *ru, const struct ab_channel *c, uint8_t current)
{
    if (ru->enabled == 0u) { return AB_OUTPUT_OFF; }
    if (c == NULL || c->status != AB_CH_OK) { return AB_OUTPUT_ON; }
    const int64_t v = c->value_e4, lo = ru->low_e4, hi = ru->high_e4, h = ru->hysteresis_e4;
    const bool watch_hi = ru->trigger != AB_TRIGGER_BELOW;
    const bool watch_lo = ru->trigger != AB_TRIGGER_ABOVE;
    if ((watch_hi && v > hi) || (watch_lo && v < lo)) { return AB_OUTPUT_ON; }
    if ((!watch_hi || v <= hi - h) && (!watch_lo || v >= lo + h)) { return AB_OUTPUT_OFF; }
    return current == AB_OUTPUT_ON ? AB_OUTPUT_ON : AB_OUTPUT_OFF;
}

/* ---- record (de)serializers ---- */

static inline void ab_w_channel(struct ab_wr *w, const struct ab_channel *c)
{
    ab_w_u8(w, c->ch); ab_w_u8(w, c->kind); ab_w_u8(w, c->unit); ab_w_u8(w, c->status);
    ab_w_i32(w, c->value_e4);
}
static inline void ab_r_channel(struct ab_rd *r, struct ab_channel *c)
{
    c->ch = ab_r_u8(r); c->kind = ab_r_u8(r); c->unit = ab_r_u8(r); c->status = ab_r_u8(r);
    c->value_e4 = ab_r_i32(r);
}
static inline void ab_w_output(struct ab_wr *w, const struct ab_output *o)
{
    ab_w_u8(w, o->id); ab_w_u8(w, o->kind); ab_w_u8(w, o->state); ab_w_u8(w, o->level);
}
static inline void ab_r_output(struct ab_rd *r, struct ab_output *o)
{
    o->id = ab_r_u8(r); o->kind = ab_r_u8(r); o->state = ab_r_u8(r); o->level = ab_r_u8(r);
}
static inline void ab_w_rule(struct ab_wr *w, const struct ab_rule *ru)
{
    ab_w_u8(w, ru->output); ab_w_u8(w, ru->ch); ab_w_u8(w, ru->trigger); ab_w_u8(w, ru->enabled);
    ab_w_i32(w, ru->low_e4); ab_w_i32(w, ru->high_e4); ab_w_i32(w, ru->hysteresis_e4);
}
static inline void ab_r_rule(struct ab_rd *r, struct ab_rule *ru)
{
    ru->output = ab_r_u8(r); ru->ch = ab_r_u8(r); ru->trigger = ab_r_u8(r); ru->enabled = ab_r_u8(r);
    ru->low_e4 = ab_r_i32(r); ru->high_e4 = ab_r_i32(r); ru->hysteresis_e4 = ab_r_i32(r);
}

/** Validates an array of outputs: each valid, ids unique. */
static inline bool ab_outputs_valid(const struct ab_output *o, uint8_t n)
{
    uint8_t seen = 0u;
    if (n > AB_MAX_OUTPUTS) { return false; }
    for (uint8_t i = 0; i < n; i++) {
        if (!ab_output_valid(&o[i]) || (seen & (1u << o[i].id)) != 0u) { return false; }
        seen = (uint8_t)(seen | (1u << o[i].id));
    }
    return true;
}
/** Validates an array of rules: each valid, at most one rule per output. */
static inline bool ab_rules_valid(const struct ab_rule *ru, uint8_t n)
{
    uint8_t seen = 0u;
    if (n > AB_MAX_RULES) { return false; }
    for (uint8_t i = 0; i < n; i++) {
        if (!ab_rule_valid(&ru[i]) || (seen & (1u << ru[i].output)) != 0u) { return false; }
        seen = (uint8_t)(seen | (1u << ru[i].output));
    }
    return true;
}

/* ------------------------------------------------------------------------------------ */
/* Frame codecs. encode -> frame length (> 0) or 0 on invalid input / small buffer.     */
/*               decode -> true only for a fully valid frame of exactly `len` bytes.    */
/* ------------------------------------------------------------------------------------ */

/** Encodes a telemetry frame (node). */
static inline size_t ab_telemetry_encode(const struct ab_telemetry *t, uint8_t *buf, size_t cap)
{
    struct ab_wr w = { buf, cap, 0u, false };
    if (t->n_channels == 0u || t->n_channels > AB_MAX_CHANNELS || !ab_outputs_valid(t->outputs, t->n_outputs) ||
        t->mode > AB_MODE_MANUAL || (t->faults & (uint16_t)~AB_FAULT_MASK_ALL) != 0u) {
        return 0u;
    }
    for (uint8_t i = 0; i < t->n_channels; i++) {
        if (!ab_channel_valid(&t->channels[i])) { return 0u; }
    }
    ab_w_hdr(&w, AB_MSG_TELEMETRY);
    ab_w_u64(&w, t->node_uid); ab_w_u32(&w, t->seq); ab_w_u16(&w, t->sample_age_ms); ab_w_u16(&w, t->faults);
    ab_w_u8(&w, t->mode); ab_w_u8(&w, t->n_channels); ab_w_u8(&w, t->n_outputs); ab_w_u8(&w, 0u);
    for (uint8_t i = 0; i < t->n_channels; i++) { ab_w_channel(&w, &t->channels[i]); }
    for (uint8_t i = 0; i < t->n_outputs; i++) { ab_w_output(&w, &t->outputs[i]); }
    return w.err ? 0u : w.len;
}

/** Decodes and validates a telemetry frame (gateway). Duplicate channel indices are rejected. */
static inline bool ab_telemetry_decode(const uint8_t *buf, size_t len, struct ab_telemetry *t)
{
    struct ab_rd r = { buf, len, 0u, false };
    uint8_t seen = 0u;
    if (!ab_r_hdr(&r, AB_MSG_TELEMETRY)) { return false; }
    t->node_uid = ab_r_u64(&r); t->seq = ab_r_u32(&r); t->sample_age_ms = ab_r_u16(&r); t->faults = ab_r_u16(&r);
    t->mode = ab_r_u8(&r); t->n_channels = ab_r_u8(&r); t->n_outputs = ab_r_u8(&r);
    if (ab_r_u8(&r) != 0u || r.err) { return false; }
    if (t->n_channels == 0u || t->n_channels > AB_MAX_CHANNELS || t->n_outputs > AB_MAX_OUTPUTS ||
        t->mode > AB_MODE_MANUAL || (t->faults & (uint16_t)~AB_FAULT_MASK_ALL) != 0u) {
        return false;
    }
    for (uint8_t i = 0; i < t->n_channels; i++) {
        ab_r_channel(&r, &t->channels[i]);
        if (r.err || !ab_channel_valid(&t->channels[i]) || (seen & (1u << t->channels[i].ch)) != 0u) { return false; }
        seen = (uint8_t)(seen | (1u << t->channels[i].ch));
    }
    for (uint8_t i = 0; i < t->n_outputs; i++) { ab_r_output(&r, &t->outputs[i]); }
    return ab_r_done(&r) && ab_outputs_valid(t->outputs, t->n_outputs);
}

/** Encodes a state frame (node). */
static inline size_t ab_state_encode(const struct ab_state *s, uint8_t *buf, size_t cap)
{
    struct ab_wr w = { buf, cap, 0u, false };
    if (!ab_outputs_valid(s->outputs, s->n_outputs) || !ab_rules_valid(s->rules, s->n_rules) ||
        s->mode > AB_MODE_MANUAL || s->report_interval_s < AB_REPORT_INTERVAL_MIN_S ||
        s->report_interval_s > AB_REPORT_INTERVAL_MAX_S || (s->faults & (uint16_t)~AB_FAULT_MASK_ALL) != 0u) {
        return 0u;
    }
    ab_w_hdr(&w, AB_MSG_STATE);
    ab_w_u64(&w, s->node_uid); ab_w_u32(&w, s->cmd_seq); ab_w_u16(&w, s->faults); ab_w_u16(&w, s->report_interval_s);
    ab_w_u8(&w, s->mode); ab_w_u8(&w, s->n_outputs); ab_w_u8(&w, s->n_rules); ab_w_u8(&w, 0u);
    ab_w_u8(&w, s->fw_major); ab_w_u8(&w, s->fw_minor); ab_w_u8(&w, s->fw_patch); ab_w_u8(&w, 0u);
    for (uint8_t i = 0; i < s->n_outputs; i++) { ab_w_output(&w, &s->outputs[i]); }
    for (uint8_t i = 0; i < s->n_rules; i++) { ab_w_rule(&w, &s->rules[i]); }
    return w.err ? 0u : w.len;
}

/** Decodes and validates a state frame (gateway). */
static inline bool ab_state_decode(const uint8_t *buf, size_t len, struct ab_state *s)
{
    struct ab_rd r = { buf, len, 0u, false };
    if (!ab_r_hdr(&r, AB_MSG_STATE)) { return false; }
    s->node_uid = ab_r_u64(&r); s->cmd_seq = ab_r_u32(&r); s->faults = ab_r_u16(&r); s->report_interval_s = ab_r_u16(&r);
    s->mode = ab_r_u8(&r); s->n_outputs = ab_r_u8(&r); s->n_rules = ab_r_u8(&r);
    if (ab_r_u8(&r) != 0u) { return false; }
    s->fw_major = ab_r_u8(&r); s->fw_minor = ab_r_u8(&r); s->fw_patch = ab_r_u8(&r);
    if (ab_r_u8(&r) != 0u || r.err || s->n_outputs > AB_MAX_OUTPUTS || s->n_rules > AB_MAX_RULES) { return false; }
    for (uint8_t i = 0; i < s->n_outputs; i++) { ab_r_output(&r, &s->outputs[i]); }
    for (uint8_t i = 0; i < s->n_rules; i++) { ab_r_rule(&r, &s->rules[i]); }
    return ab_r_done(&r) && s->mode <= AB_MODE_MANUAL && ab_outputs_valid(s->outputs, s->n_outputs) &&
           ab_rules_valid(s->rules, s->n_rules) && s->report_interval_s >= AB_REPORT_INTERVAL_MIN_S &&
           s->report_interval_s <= AB_REPORT_INTERVAL_MAX_S && (s->faults & (uint16_t)~AB_FAULT_MASK_ALL) == 0u;
}

/** Validates a capabilities structure (known kinds, canonical units, unique indices). */
static inline bool ab_caps_valid(const struct ab_caps *c)
{
    uint8_t seen_ch = 0u, seen_out = 0u, unit;
    int32_t lo, hi;
    bool lvl;
    if (c->n_channels == 0u || c->n_channels > AB_MAX_CHANNELS || c->n_outputs > AB_MAX_OUTPUTS) { return false; }
    for (uint8_t i = 0; i < c->n_channels; i++) {
        const struct ab_channel_cap *x = &c->channels[i];
        if (x->ch >= AB_MAX_CHANNELS || !ab_channel_kind_info(x->kind, &unit, &lo, &hi) || x->unit != unit ||
            (seen_ch & (1u << x->ch)) != 0u) {
            return false;
        }
        seen_ch = (uint8_t)(seen_ch | (1u << x->ch));
    }
    for (uint8_t i = 0; i < c->n_outputs; i++) {
        const struct ab_output_cap *x = &c->outputs[i];
        if (x->id >= AB_MAX_OUTPUTS || !ab_output_kind_info(x->kind, &lvl) || (seen_out & (1u << x->id)) != 0u) {
            return false;
        }
        seen_out = (uint8_t)(seen_out | (1u << x->id));
    }
    return true;
}

/** Encodes a capabilities frame (node). */
static inline size_t ab_caps_encode(const struct ab_caps *c, uint8_t *buf, size_t cap)
{
    struct ab_wr w = { buf, cap, 0u, false };
    if (!ab_caps_valid(c)) { return 0u; }
    ab_w_hdr(&w, AB_MSG_CAPS);
    ab_w_u64(&w, c->node_uid); ab_w_u8(&w, c->n_channels); ab_w_u8(&w, c->n_outputs); ab_w_u16(&w, 0u);
    for (uint8_t i = 0; i < c->n_channels; i++) {
        ab_w_u8(&w, c->channels[i].ch); ab_w_u8(&w, c->channels[i].kind); ab_w_u8(&w, c->channels[i].unit); ab_w_u8(&w, 0u);
    }
    for (uint8_t i = 0; i < c->n_outputs; i++) {
        ab_w_u8(&w, c->outputs[i].id); ab_w_u8(&w, c->outputs[i].kind); ab_w_u16(&w, 0u);
    }
    return w.err ? 0u : w.len;
}

/** Decodes and validates a capabilities frame (gateway). */
static inline bool ab_caps_decode(const uint8_t *buf, size_t len, struct ab_caps *c)
{
    struct ab_rd r = { buf, len, 0u, false };
    if (!ab_r_hdr(&r, AB_MSG_CAPS)) { return false; }
    c->node_uid = ab_r_u64(&r); c->n_channels = ab_r_u8(&r); c->n_outputs = ab_r_u8(&r);
    if (ab_r_u16(&r) != 0u || r.err || c->n_channels > AB_MAX_CHANNELS || c->n_outputs > AB_MAX_OUTPUTS) { return false; }
    for (uint8_t i = 0; i < c->n_channels; i++) {
        c->channels[i].ch = ab_r_u8(&r); c->channels[i].kind = ab_r_u8(&r); c->channels[i].unit = ab_r_u8(&r);
        if (ab_r_u8(&r) != 0u) { return false; }
    }
    for (uint8_t i = 0; i < c->n_outputs; i++) {
        c->outputs[i].id = ab_r_u8(&r); c->outputs[i].kind = ab_r_u8(&r);
        if (ab_r_u16(&r) != 0u) { return false; }
    }
    return ab_r_done(&r) && ab_caps_valid(c);
}

/* ------------------------------------------------------------------------------------ */
/* Commands                                                                             */
/* ------------------------------------------------------------------------------------ */

/** Payload length (bytes after the 40-byte fixed part) for a command type; -1 if unknown. */
static inline int ab_cmd_payload_len(uint8_t type)
{
    switch (type) {
    case AB_CMD_SET_MODE: return 4;
    case AB_CMD_SET_OUTPUT: return 4;
    case AB_CMD_SET_RULE: return (int)AB_RULE_REC_LEN;
    case AB_CMD_SET_REPORT_INTERVAL: return 4;
    case AB_CMD_IDENTIFY: return 4;
    case AB_CMD_REQUEST_STATE: return 0;
    /* AB_CMD_START_PAIRING is gateway-executed and has no on-air form. */
    default: return -1;
    }
}

/**
 * Structural + range validation of a command, independent of node state.
 * Returns AB_OK or the ab_reason to report. Checks:
 *  - seq >= 1 and 1 <= ttl_ms <= AB_CMD_TTL_MAX_MS (ttl 0 means already expired),
 *  - known type, and per-type parameter ranges (mode, output index/state/level, rule,
 *    report interval 5..3600 s, identify 1..60 s).
 * Capability checks (does this output/channel exist? rule thresholds inside the channel kind's
 * range? level allowed for this output kind?) need the node's own caps and are done by
 * the node after this, followed by replay and mode checks - see README "Node command
 * processing order".
 */
static inline enum ab_reason ab_cmd_validate(const struct ab_cmd *c)
{
    if (c->seq == 0u) { return AB_REASON_INVALID; }
    if (c->ttl_ms == 0u) { return AB_REASON_EXPIRED; }
    if (c->ttl_ms > AB_CMD_TTL_MAX_MS) { return AB_REASON_INVALID; }
    switch (c->type) {
    case AB_CMD_SET_MODE:
        return c->p.set_mode.mode <= AB_MODE_MANUAL ? AB_OK : AB_REASON_OUT_OF_RANGE;
    case AB_CMD_SET_OUTPUT:
        if (c->p.set_output.output >= AB_MAX_OUTPUTS || c->p.set_output.state > AB_OUTPUT_ON) {
            return AB_REASON_OUT_OF_RANGE;
        }
        /* A level (PWM %) is only meaningful while on; 0 = "no level". */
        if (c->p.set_output.level > 100u || (c->p.set_output.level != 0u && c->p.set_output.state != AB_OUTPUT_ON)) {
            return AB_REASON_OUT_OF_RANGE;
        }
        return AB_OK;
    case AB_CMD_SET_RULE:
        return ab_rule_valid(&c->p.set_rule) ? AB_OK : AB_REASON_OUT_OF_RANGE;
    case AB_CMD_SET_REPORT_INTERVAL:
        return (c->p.set_report_interval.interval_s >= AB_REPORT_INTERVAL_MIN_S &&
                c->p.set_report_interval.interval_s <= AB_REPORT_INTERVAL_MAX_S)
                   ? AB_OK
                   : AB_REASON_OUT_OF_RANGE;
    case AB_CMD_IDENTIFY:
        return (c->p.identify.duration_s >= 1u && c->p.identify.duration_s <= 60u) ? AB_OK : AB_REASON_OUT_OF_RANGE;
    case AB_CMD_REQUEST_STATE:
        return AB_OK;
    default:
        return AB_REASON_UNSUPPORTED;
    }
}

/** Encodes a command frame (gateway). Refuses (returns 0) to encode an invalid command. */
static inline size_t ab_cmd_encode(const struct ab_cmd *c, uint8_t *buf, size_t cap)
{
    struct ab_wr w = { buf, cap, 0u, false };
    if (ab_cmd_validate(c) != AB_OK) { return 0u; }
    ab_w_hdr(&w, AB_MSG_CMD);
    ab_w_u64(&w, c->target_uid); ab_w_bytes(&w, c->cmd_id, sizeof c->cmd_id); ab_w_u32(&w, c->seq);
    ab_w_u32(&w, c->ttl_ms); ab_w_u8(&w, c->type); ab_w_u8(&w, 0u); ab_w_u16(&w, 0u);
    switch (c->type) {
    case AB_CMD_SET_MODE: ab_w_u8(&w, c->p.set_mode.mode); ab_w_u8(&w, 0u); ab_w_u16(&w, 0u); break;
    case AB_CMD_SET_OUTPUT:
        ab_w_u8(&w, c->p.set_output.output); ab_w_u8(&w, c->p.set_output.state);
        ab_w_u8(&w, c->p.set_output.level); ab_w_u8(&w, 0u);
        break;
    case AB_CMD_SET_RULE: ab_w_rule(&w, &c->p.set_rule); break;
    case AB_CMD_SET_REPORT_INTERVAL: ab_w_u16(&w, c->p.set_report_interval.interval_s); ab_w_u16(&w, 0u); break;
    case AB_CMD_IDENTIFY: ab_w_u8(&w, c->p.identify.duration_s); ab_w_u8(&w, 0u); ab_w_u16(&w, 0u); break;
    default: break; /* REQUEST_STATE: no payload */
    }
    return w.err ? 0u : w.len;
}

/**
 * Decodes a command frame written to the Command characteristic (node).
 * Returns AB_OK, or the reason the frame must be rejected:
 *  - AB_REASON_INVALID: bad header, wrong total length for the type, non-zero reserved
 *    bytes, seq 0, or TTL beyond the maximum;
 *  - AB_REASON_UNSUPPORTED: unknown command type;
 *  - AB_REASON_OUT_OF_RANGE / AB_REASON_EXPIRED: from ab_cmd_validate().
 * `out->cmd_id` and `out->seq` are filled whenever the fixed part could be read, so the
 * node can still address its rejection ack to the right command.
 */
static inline enum ab_reason ab_cmd_decode(const uint8_t *buf, size_t len, struct ab_cmd *out)
{
    struct ab_rd r = { buf, len, 0u, false };
    int plen;
    memset(out, 0, sizeof *out);
    if (!ab_r_hdr(&r, AB_MSG_CMD)) { return AB_REASON_INVALID; }
    out->target_uid = ab_r_u64(&r); ab_r_bytes(&r, out->cmd_id, sizeof out->cmd_id); out->seq = ab_r_u32(&r);
    out->ttl_ms = ab_r_u32(&r); out->type = ab_r_u8(&r);
    if (ab_r_u8(&r) != 0u || ab_r_u16(&r) != 0u || r.err) { return AB_REASON_INVALID; }
    plen = ab_cmd_payload_len(out->type);
    if (plen < 0) { return AB_REASON_UNSUPPORTED; }
    /* Exact length: no trailing bytes, no truncated payloads. */
    if (len != AB_CMD_FIXED_LEN + (size_t)plen) { return AB_REASON_INVALID; }
    switch (out->type) {
    case AB_CMD_SET_MODE:
        out->p.set_mode.mode = ab_r_u8(&r);
        if (ab_r_u8(&r) != 0u || ab_r_u16(&r) != 0u) { return AB_REASON_INVALID; }
        break;
    case AB_CMD_SET_OUTPUT:
        out->p.set_output.output = ab_r_u8(&r); out->p.set_output.state = ab_r_u8(&r);
        out->p.set_output.level = ab_r_u8(&r);
        if (ab_r_u8(&r) != 0u) { return AB_REASON_INVALID; }
        break;
    case AB_CMD_SET_RULE: ab_r_rule(&r, &out->p.set_rule); break;
    case AB_CMD_SET_REPORT_INTERVAL:
        out->p.set_report_interval.interval_s = ab_r_u16(&r);
        if (ab_r_u16(&r) != 0u) { return AB_REASON_INVALID; }
        break;
    case AB_CMD_IDENTIFY:
        out->p.identify.duration_s = ab_r_u8(&r);
        if (ab_r_u8(&r) != 0u || ab_r_u16(&r) != 0u) { return AB_REASON_INVALID; }
        break;
    default: break;
    }
    if (!ab_r_done(&r)) { return AB_REASON_INVALID; }
    return ab_cmd_validate(out);
}

/** Replay classification of an incoming command against the node's persisted counters. */
enum ab_replay { AB_REPLAY_NEW = 0, AB_REPLAY_DUPLICATE = 1, AB_REPLAY_STALE = 2 };

/**
 * Sequence / replay rule (node side). The node persists `last_seq` and `last_cmd_id`
 * of the last ACCEPTED command (before acking it):
 *  - seq >  last_seq                         -> NEW: process it.
 *  - seq == last_seq and same cmd_id         -> DUPLICATE: a QoS 1 / GATT retransmit of a
 *                                               command already handled. Do NOT re-apply;
 *                                               re-send the previous ack (idempotent).
 *  - anything else (older seq, or same seq
 *    with a different cmd_id)                -> STALE: reject with AB_REASON_REPLAY.
 * The cloud keeps a per-node counter and resyncs it from `cmdSeq` in state messages, so
 * a factory-reset node (last_seq = 0) or a restored table never deadlocks.
 */
static inline enum ab_replay ab_cmd_replay_check(uint32_t last_seq, const uint8_t last_cmd_id[16], const struct ab_cmd *c)
{
    if (c->seq > last_seq) { return AB_REPLAY_NEW; }
    if (c->seq == last_seq && memcmp(last_cmd_id, c->cmd_id, 16u) == 0) { return AB_REPLAY_DUPLICATE; }
    return AB_REPLAY_STALE;
}

/* ------------------------------------------------------------------------------------ */
/* Acks                                                                                 */
/* ------------------------------------------------------------------------------------ */

/** Encodes an ack frame (node). `reason` must be AB_OK iff result == APPLIED. */
static inline size_t ab_ack_encode(const struct ab_ack *a, uint8_t *buf, size_t cap)
{
    struct ab_wr w = { buf, cap, 0u, false };
    bool consistent = (a->result == AB_RESULT_APPLIED && a->reason == AB_OK) ||
                      (a->result == AB_RESULT_REJECTED && ab_reason_name(a->reason) != NULL);
    if (!consistent || a->mode > AB_MODE_MANUAL || !ab_outputs_valid(a->outputs, a->n_outputs) ||
        !ab_rules_valid(a->rules, a->n_rules) || (a->faults & (uint16_t)~AB_FAULT_MASK_ALL) != 0u) {
        return 0u;
    }
    ab_w_hdr(&w, AB_MSG_ACK);
    ab_w_u64(&w, a->node_uid); ab_w_bytes(&w, a->cmd_id, sizeof a->cmd_id); ab_w_u32(&w, a->seq);
    ab_w_u8(&w, a->result); ab_w_u8(&w, a->reason); ab_w_u16(&w, a->faults);
    ab_w_u8(&w, a->mode); ab_w_u8(&w, a->n_outputs); ab_w_u8(&w, a->n_rules); ab_w_u8(&w, 0u);
    for (uint8_t i = 0; i < a->n_outputs; i++) { ab_w_output(&w, &a->outputs[i]); }
    for (uint8_t i = 0; i < a->n_rules; i++) { ab_w_rule(&w, &a->rules[i]); }
    return w.err ? 0u : w.len;
}

/** Decodes and validates an ack frame (gateway). */
static inline bool ab_ack_decode(const uint8_t *buf, size_t len, struct ab_ack *a)
{
    struct ab_rd r = { buf, len, 0u, false };
    if (!ab_r_hdr(&r, AB_MSG_ACK)) { return false; }
    a->node_uid = ab_r_u64(&r); ab_r_bytes(&r, a->cmd_id, sizeof a->cmd_id); a->seq = ab_r_u32(&r);
    a->result = ab_r_u8(&r); a->reason = ab_r_u8(&r); a->faults = ab_r_u16(&r);
    a->mode = ab_r_u8(&r); a->n_outputs = ab_r_u8(&r); a->n_rules = ab_r_u8(&r);
    if (ab_r_u8(&r) != 0u || r.err || a->n_outputs > AB_MAX_OUTPUTS || a->n_rules > AB_MAX_RULES) { return false; }
    for (uint8_t i = 0; i < a->n_outputs; i++) { ab_r_output(&r, &a->outputs[i]); }
    for (uint8_t i = 0; i < a->n_rules; i++) { ab_r_rule(&r, &a->rules[i]); }
    if (!ab_r_done(&r)) { return false; }
    return ((a->result == AB_RESULT_APPLIED && a->reason == AB_OK) ||
            (a->result == AB_RESULT_REJECTED && ab_reason_name(a->reason) != NULL)) &&
           a->seq != 0u && a->mode <= AB_MODE_MANUAL && ab_outputs_valid(a->outputs, a->n_outputs) &&
           ab_rules_valid(a->rules, a->n_rules) && (a->faults & (uint16_t)~AB_FAULT_MASK_ALL) == 0u;
}

/* ------------------------------------------------------------------------------------ */
/* Compile-time checks                                                                  */
/* ------------------------------------------------------------------------------------ */

#ifdef __cplusplus
#define AB_STATIC_ASSERT static_assert
#else
#define AB_STATIC_ASSERT _Static_assert
#endif

AB_STATIC_ASSERT(AB_TELEMETRY_MAX_LEN == 104u, "telemetry frame size changed: update README MTU math");
AB_STATIC_ASSERT(AB_STATE_MAX_LEN == 108u, "state frame size changed: update README MTU math");
AB_STATIC_ASSERT(AB_CAPS_MAX_LEN == 64u, "caps frame size changed: update README MTU math");
AB_STATIC_ASSERT(AB_CMD_MAX_LEN == 56u, "command frame size changed: update README MTU math");
AB_STATIC_ASSERT(AB_ACK_MAX_LEN == 120u, "ack frame size changed: update README MTU math");
AB_STATIC_ASSERT(AB_ATT_MTU_MIN <= AB_ATT_MTU_PREFERRED, "largest frame must fit the preferred MTU");
AB_STATIC_ASSERT(AB_MAX_OUTPUTS <= 8u && AB_MAX_CHANNELS <= 8u, "uniqueness bitmaps are 8 bits wide");
AB_STATIC_ASSERT(AB_RULE_REC_LEN == 4u + 3u * 4u, "rule record = 4 x u8 + 3 x i32 (unchanged size, ADR-0007)");
AB_STATIC_ASSERT(AB_ADV_MFG_LEN == 2u + 1u + 1u + 8u, "advertising mfg data layout changed");
AB_STATIC_ASSERT(AB_VALUE_ABS_MAX_E4 <= INT32_MAX, "value bound must fit int32");

#ifdef __cplusplus
}
#endif

#endif /* AUTOBREW_PROTOCOL_H */
