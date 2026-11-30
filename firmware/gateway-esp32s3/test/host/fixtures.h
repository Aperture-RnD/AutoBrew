/*
 * fixtures.h - shared helpers for the gateway host unit tests (Unity).
 */
#ifndef FIXTURES_H
#define FIXTURES_H

#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "autobrew_protocol.h"
#include "router.h"

#define UID_A 0x1a2b3c4d5e6f7081ull
#define UID_B 0x51a0000000000002ull
#define UID_C 0x0badc0ffee000003ull
#define NODE_A "n-1a2b3c4d5e6f7081"
#define NODE_B "n-51a0000000000002"
#define NODE_C "n-0badc0ffee000003"
#define GW_ID "gw-51a000000001"
#define NOW_MS 1795000000000LL /* 2026-11 */

/** Valid caps for `uid`: temperature + SG channels, LED + buzzer outputs. */
static inline struct ab_caps fx_caps(uint64_t uid)
{
    struct ab_caps c;
    memset(&c, 0, sizeof c);
    c.node_uid = uid;
    c.n_channels = 2u;
    c.channels[0] = (struct ab_channel_cap){ 0u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC };
    c.channels[1] = (struct ab_channel_cap){ 1u, AB_KIND_SPECIFIC_GRAVITY, AB_UNIT_SG };
    c.n_outputs = 2u;
    c.outputs[0] = (struct ab_output_cap){ 0u, AB_OUT_LED };
    c.outputs[1] = (struct ab_output_cap){ 1u, AB_OUT_BUZZER };
    return c;
}

/** Encodes a telemetry frame for `uid` with temperature `temp_e4`; returns its length. */
static inline size_t fx_telemetry(uint64_t uid, uint32_t seq, int32_t temp_e4, uint16_t age_ms, uint8_t *buf,
                                  size_t cap)
{
    struct ab_telemetry t;
    memset(&t, 0, sizeof t);
    t.node_uid = uid;
    t.seq = seq;
    t.sample_age_ms = age_ms;
    t.mode = AB_MODE_AUTO;
    t.n_channels = 2u;
    t.channels[0] = (struct ab_channel){ 0u, AB_KIND_TEMPERATURE, AB_UNIT_DEGC, AB_CH_OK, temp_e4 };
    t.channels[1] = (struct ab_channel){ 1u, AB_KIND_SPECIFIC_GRAVITY, AB_UNIT_SG, AB_CH_FAULT, 0 };
    t.n_outputs = 1u;
    t.outputs[0] = (struct ab_output){ 0u, AB_OUT_LED, AB_OUTPUT_ON, 40u };
    return ab_telemetry_encode(&t, buf, cap);
}

/** Router with links A (slot 0) and B (slot 1) verified. */
static inline void fx_router_ab(rt_ctx_t *rt)
{
    struct ab_caps ca = fx_caps(UID_A), cb = fx_caps(UID_B);
    rt_init(rt, GW_ID);
    rt_link_up(rt, 0, UID_A, &ca);
    rt_link_up(rt, 1, UID_B, &cb);
}

/** Builds a command JSON for `node` with the given type-specific fields (already JSON). */
static inline size_t fx_cmd(char *buf, size_t cap, const char *node, const char *cmd_id, uint32_t seq,
                            int64_t issued, int64_t expires, const char *type_and_params)
{
    const int n = snprintf(buf, cap,
                           "{\"v\":1,\"cmdId\":\"%s\",\"nodeId\":\"%s\",\"seq\":%u,\"issuedAt\":%lld,"
                           "\"expiresAt\":%lld,%s}",
                           cmd_id, node, (unsigned)seq, (long long)issued, (long long)expires, type_and_params);
    return n < 0 ? 0u : (size_t)n;
}

#define CMD_ID_1 "0f8fad5b-d9cb-469f-a165-70867728950e"
#define CMD_ID_2 "7d444840-9dc0-41a2-b1d3-2f1c7c6e0a11"

/** Topic for `node` under gateway `gw`. */
static inline size_t fx_topic(char *buf, size_t cap, const char *gw, const char *node)
{
    const int n = snprintf(buf, cap, "autobrew/v1/gw/%s/node/%s/cmd", gw, node);
    return n < 0 ? 0u : (size_t)n;
}

#endif /* FIXTURES_H */
