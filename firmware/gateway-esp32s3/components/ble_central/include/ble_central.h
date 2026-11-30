/*
 * ble_central.h - NimBLE central for up to 2 bonded AutoBrew nodes (+1 pairing link).
 *
 * Link security (ADR-0006, firmware/protocol README §1): LE Secure Connections only, passkey
 * entry (gateway = KeyboardOnly), MITM-protected => security level 4 with a 128-bit key. A link
 * is reported READY (BC_EV_LINK_UP) only after ALL of:
 *   - encryption changed successfully and the link is encrypted + authenticated + bonded with
 *     a 16-byte key;
 *   - the peer's resolved identity address is in the gateway bond map, which records the node
 *     UID each bond was created for (inside a startPairing window);
 *   - ATT MTU >= AB_ATT_MTU_MIN, the AutoBrew service and all characteristics are present;
 *   - the Capabilities frame decodes and its node_uid equals the bond map UID.
 * Only then are notifications forwarded and commands accepted on that link.
 *
 * Reconnect: bonded nodes are re-connected whenever they advertise, with per-node
 * exponential backoff + jitter between attempts.
 */
#ifndef BLE_CENTRAL_H
#define BLE_CENTRAL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "autobrew_protocol.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define BC_MAX_LINKS 3
#define BC_MAX_BONDS 4

typedef enum {
    BC_EV_LINK_UP = 1, /* slot verified: uid + caps valid */
    BC_EV_LINK_DOWN,   /* slot lost (was up) */
    BC_EV_FRAME,       /* notification/read on a READY link */
    BC_EV_WRITE_DONE,  /* command write finished; status 0 = ATT write response received */
    BC_EV_PAIR_DONE,   /* pairing window result; status = AB_OK or AB_REASON_* */
} bc_event_type_t;

typedef enum {
    BC_CHR_TELEMETRY = 1,
    BC_CHR_STATE,
    BC_CHR_ACK,
} bc_chr_t;

typedef struct {
    uint8_t type;
    int8_t slot;
    uint8_t chr;
    uint8_t len;
    uint64_t uid;
    int64_t rx_mono_ms;
    uint32_t cookie;
    int status;
    int att_err; /* WRITE_DONE only: 0 = write response, 1..255 = ATT error code, -1 = no ATT response */
    uint8_t data[AB_FRAME_MAX_LEN];
    struct ab_caps caps; /* LINK_UP only */
} bc_event_t;

typedef void (*bc_event_cb_t)(const bc_event_t *ev);

/** Initializes NimBLE (after Wi-Fi provisioning released it) and starts scanning. */
esp_err_t bc_start(bc_event_cb_t cb);

/**
 * Writes a command frame to `slot`, only if that slot is READY and its verified UID equals
 * `expected_uid` (checked again here, under the lock, because the link may have changed since
 * the router decided). Completion is reported as BC_EV_WRITE_DONE with `cookie`.
 */
esp_err_t bc_write_command(int slot, uint64_t expected_uid, const uint8_t *frame, size_t len, uint32_t cookie);

/**
 * Opens a gateway pairing window for `uid` (ADR-0006 rev. 2 §9): scans for that node's
 * PAIRABLE advertisement and bonds with LESC passkey entry. The passkey is copied into RAM
 * owned by this module and wiped when the window ends. Result: BC_EV_PAIR_DONE.
 * Returns ESP_ERR_INVALID_STATE if another pairing is in progress (busy).
 */
esp_err_t bc_start_pairing(uint64_t uid, const char passkey[7], uint32_t window_ms, uint32_t cookie);

/** True if `uid` is bonded AND currently READY. */
bool bc_is_ready(uint64_t uid);

/** Re-reads the State characteristic of a READY slot (delivered as BC_EV_FRAME / STATE). */
esp_err_t bc_refresh_state(int slot);

/** Drops a link (e.g. the router refused it). */
void bc_disconnect(int slot);

#ifdef __cplusplus
}
#endif

#endif /* BLE_CENTRAL_H */
