/*
 * ble_central.c - NimBLE central: scan, connect, LESC level-4 security, bond-map identity
 * verification, GATT discovery/subscription, command writes, pairing windows.
 *
 * Concurrency: NimBLE callbacks run in the host task; the public API is called from the gateway
 * core task; the pairing timeout runs in the esp_timer task. All shared state is guarded by
 * one recursive mutex (NimBLE may invoke a callback synchronously from inside an API call).
 * Events go out through the app callback, which only copies them into a queue.
 */
#include "ble_central.h"

#include <string.h>

#include "ab_util.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "nvs.h"
#include "sdkconfig.h"

/* Provided by NimBLE's config store (persists bonds to NVS; CONFIG_BT_NIMBLE_NVS_PERSIST). */
void ble_store_config_init(void);

static const char *TAG = "ble";

#define LOCK() (void)xSemaphoreTakeRecursive(s_mtx, portMAX_DELAY)
#define UNLOCK() (void)xSemaphoreGiveRecursive(s_mtx)

typedef enum {
    ST_FREE = 0,
    ST_CONNECTING,
    ST_SECURING,
    ST_MTU,
    ST_DISC_SVC,
    ST_DISC_CHR,
    ST_DISC_DSC,
    ST_SUBSCRIBE,
    ST_READ_CAPS,
    ST_READ_STATE,
    ST_READY,
} slot_state_t;

typedef struct {
    slot_state_t st;
    uint16_t conn;
    uint64_t uid;   /* expected identity (bond map / pairing target) */
    bool pairing;   /* this link is the pairing-window link */
    int bond_idx;   /* bond map entry (-1 while pairing, until bonded) */
    uint16_t svc_start, svc_end;
    uint16_t h_caps, h_tel, h_state, h_cmd, h_ack;
    uint16_t c_tel, c_state, c_ack;
    uint8_t sub_step;
    struct ab_caps caps;
} slot_t;

/** Persisted bond map entry: which node UID a bonded identity address belongs to. */
typedef struct {
    bool used;
    ble_addr_t addr;
    uint64_t uid;
} bond_t;

typedef struct {
    int64_t next_try_ms;
    ab_backoff_t bo;
} bond_rt_t;

static SemaphoreHandle_t s_mtx;
static StaticSemaphore_t s_mtx_buf;
static bc_event_cb_t s_cb;
static slot_t s_slots[BC_MAX_LINKS];
static bond_t s_bonds[BC_MAX_BONDS];
static bond_rt_t s_bond_rt[BC_MAX_BONDS];
static uint8_t s_own_addr_type;
static bool s_synced;
static bool s_scanning;

static struct {
    bool active;
    uint64_t uid;
    char passkey[7]; /* SECRET: wiped in finish_pairing(); never logged */
    uint32_t cookie;
    int slot;
    esp_timer_handle_t timer;
} s_pair;

static const ble_uuid128_t UUID_SVC = BLE_UUID128_INIT(AB_UUID128_LE(AB_UUID16_SERVICE));
static const ble_uuid128_t UUID_CAPS = BLE_UUID128_INIT(AB_UUID128_LE(AB_UUID16_CAPS));
static const ble_uuid128_t UUID_TEL = BLE_UUID128_INIT(AB_UUID128_LE(AB_UUID16_TELEMETRY));
static const ble_uuid128_t UUID_STATE = BLE_UUID128_INIT(AB_UUID128_LE(AB_UUID16_STATE));
static const ble_uuid128_t UUID_CMD = BLE_UUID128_INIT(AB_UUID128_LE(AB_UUID16_COMMAND));
static const ble_uuid128_t UUID_ACK = BLE_UUID128_INIT(AB_UUID128_LE(AB_UUID16_ACK));

static int gap_event(struct ble_gap_event *event, void *arg);
static void start_scan(void);

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

static void emit(const bc_event_t *ev)
{
    if (s_cb != NULL) {
        s_cb(ev);
    }
}

/* ---------------------------------- bond map --------------------------------------- */

#define BOND_NS "ab_bonds"
#define BOND_REC_LEN 16u /* used u8 · addr type u8 · addr[6] · uid u64 LE */

/** Saves the bond map (field by field; never a raw struct dump). */
static esp_err_t bonds_save(void)
{
    uint8_t blob[BC_MAX_BONDS * BOND_REC_LEN];
    memset(blob, 0, sizeof blob);
    for (int i = 0; i < BC_MAX_BONDS; i++) {
        uint8_t *p = blob + (size_t)i * BOND_REC_LEN;
        p[0] = s_bonds[i].used ? 1u : 0u;
        p[1] = s_bonds[i].addr.type;
        memcpy(p + 2, s_bonds[i].addr.val, 6);
        for (unsigned k = 0; k < 8u; k++) {
            p[8 + k] = (uint8_t)(s_bonds[i].uid >> (8u * k));
        }
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open(BOND_NS, NVS_READWRITE, &h);
    if (err == ESP_OK) {
        err = nvs_set_blob(h, "map", blob, sizeof blob);
        if (err == ESP_OK) {
            err = nvs_commit(h);
        }
        nvs_close(h);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "bond map save failed: %s", esp_err_to_name(err));
    }
    return err;
}

static void bonds_load(void)
{
    uint8_t blob[BC_MAX_BONDS * BOND_REC_LEN];
    size_t len = sizeof blob;
    nvs_handle_t h;
    memset(s_bonds, 0, sizeof s_bonds);
    if (nvs_open(BOND_NS, NVS_READONLY, &h) != ESP_OK) {
        return; /* first boot */
    }
    const esp_err_t err = nvs_get_blob(h, "map", blob, &len);
    nvs_close(h);
    if (err != ESP_OK || len != sizeof blob) {
        return;
    }
    for (int i = 0; i < BC_MAX_BONDS; i++) {
        const uint8_t *p = blob + (size_t)i * BOND_REC_LEN;
        s_bonds[i].used = p[0] == 1u;
        s_bonds[i].addr.type = p[1];
        memcpy(s_bonds[i].addr.val, p + 2, 6);
        s_bonds[i].uid = 0u;
        for (unsigned k = 0; k < 8u; k++) {
            s_bonds[i].uid |= (uint64_t)p[8 + k] << (8u * k);
        }
    }
}

static int bond_find_uid(uint64_t uid)
{
    for (int i = 0; i < BC_MAX_BONDS; i++) {
        if (s_bonds[i].used && s_bonds[i].uid == uid) {
            return i;
        }
    }
    return -1;
}

static int bond_find_addr(const ble_addr_t *a)
{
    for (int i = 0; i < BC_MAX_BONDS; i++) {
        if (s_bonds[i].used && ble_addr_cmp(&s_bonds[i].addr, a) == 0) {
            return i;
        }
    }
    return -1;
}

/** Removes a bond map entry and the stack's keys for it. */
static void bond_forget(int i)
{
    if (i < 0 || i >= BC_MAX_BONDS || !s_bonds[i].used) {
        return;
    }
    (void)ble_gap_unpair(&s_bonds[i].addr); /* also deletes NimBLE's stored keys */
    memset(&s_bonds[i], 0, sizeof s_bonds[i]);
    (void)bonds_save();
}

/**
 * Keeps the bond map and NimBLE's key store consistent: map entries without keys are useless;
 * stack bonds without a map entry are identities we cannot attribute to a UID -> deleted.
 */
static void bonds_reconcile(void)
{
    ble_addr_t peers[MYNEWT_VAL(BLE_STORE_MAX_BONDS)];
    int n = 0;
    if (ble_store_util_bonded_peers(peers, &n, (int)(sizeof peers / sizeof peers[0])) != 0) {
        n = 0;
    }
    bool changed = false;
    for (int i = 0; i < BC_MAX_BONDS; i++) {
        if (!s_bonds[i].used) {
            continue;
        }
        bool has_keys = false;
        for (int k = 0; k < n; k++) {
            has_keys = has_keys || ble_addr_cmp(&peers[k], &s_bonds[i].addr) == 0;
        }
        if (!has_keys) {
            memset(&s_bonds[i], 0, sizeof s_bonds[i]);
            changed = true;
        }
    }
    for (int k = 0; k < n; k++) {
        if (bond_find_addr(&peers[k]) < 0) {
            ESP_LOGW(TAG, "deleting stack bond with no node mapping");
            (void)ble_gap_unpair(&peers[k]);
        }
    }
    if (changed) {
        (void)bonds_save();
    }
    int count = 0;
    for (int i = 0; i < BC_MAX_BONDS; i++) {
        count += s_bonds[i].used ? 1 : 0;
        ab_backoff_init(&s_bond_rt[i].bo, CONFIG_AB_RECONNECT_BASE_MS, CONFIG_AB_RECONNECT_MAX_MS);
        s_bond_rt[i].next_try_ms = 0;
    }
    ESP_LOGI(TAG, "%d bonded node(s)", count);
}

/* ---------------------------------- slots ------------------------------------------ */

static int slot_by_conn(uint16_t conn)
{
    for (int i = 0; i < BC_MAX_LINKS; i++) {
        if (s_slots[i].st != ST_FREE && s_slots[i].st != ST_CONNECTING && s_slots[i].conn == conn) {
            return i;
        }
    }
    return -1;
}

static int slot_free(void)
{
    for (int i = 0; i < BC_MAX_LINKS; i++) {
        if (s_slots[i].st == ST_FREE) {
            return i;
        }
    }
    return -1;
}

static bool uid_busy(uint64_t uid)
{
    for (int i = 0; i < BC_MAX_LINKS; i++) {
        if (s_slots[i].st != ST_FREE && s_slots[i].uid == uid) {
            return true;
        }
    }
    return false;
}

static bool any_connecting(void)
{
    for (int i = 0; i < BC_MAX_LINKS; i++) {
        if (s_slots[i].st == ST_CONNECTING) {
            return true;
        }
    }
    return false;
}

/** Postpones the next reconnect attempt to bond `i` (exponential backoff + jitter). */
static void bond_backoff(int i)
{
    if (i >= 0 && i < BC_MAX_BONDS) {
        s_bond_rt[i].next_try_ms = now_ms() + (int64_t)ab_backoff_next(&s_bond_rt[i].bo, esp_random());
    }
}

/* ---------------------------------- pairing ---------------------------------------- */

/** Ends the pairing window exactly once: wipe the passkey, report the result. */
static void finish_pairing(int reason)
{
    if (!s_pair.active) {
        return;
    }
    s_pair.active = false;
    ab_wipe(s_pair.passkey, sizeof s_pair.passkey);
    (void)esp_timer_stop(s_pair.timer);
    if (s_pair.slot >= 0) {
        s_slots[s_pair.slot].pairing = false;
    }
    bc_event_t ev = { 0 };
    ev.type = BC_EV_PAIR_DONE;
    ev.slot = (int8_t)s_pair.slot;
    ev.uid = s_pair.uid;
    ev.cookie = s_pair.cookie;
    ev.status = reason;
    s_pair.slot = -1;
    ESP_LOGI(TAG, "pairing window closed (%d)", reason);
    emit(&ev);
}

static void on_pair_timeout(void *arg)
{
    (void)arg;
    LOCK();
    if (s_pair.active) {
        if (s_pair.slot < 0) {
            finish_pairing(AB_REASON_NODE_UNREACHABLE); /* never saw a pairable advert */
        } else {
            const int s = s_pair.slot;
            finish_pairing(AB_REASON_PAIRING_FAILED);
            if (s_slots[s].st != ST_READY) {
                (void)ble_gap_terminate(s_slots[s].conn, BLE_ERR_REM_USER_CONN_TERM);
            }
        }
    }
    UNLOCK();
}

/* ---------------------------------- link setup ------------------------------------- */

/** Aborts link setup: report pairing failure if applicable, then disconnect. */
static void fail_link(int s, const char *why)
{
    ESP_LOGW(TAG, "slot %d: %s; disconnecting", s, why);
    if (s_slots[s].pairing) {
        /* A bond created in this window but not verifiable (e.g. caps UID mismatch) is removed. */
        if (s_slots[s].bond_idx >= 0) {
            bond_forget(s_slots[s].bond_idx);
            s_slots[s].bond_idx = -1;
        }
        finish_pairing(AB_REASON_PAIRING_FAILED);
    }
    (void)ble_gap_terminate(s_slots[s].conn, BLE_ERR_REM_USER_CONN_TERM);
}

static int on_read_state(uint16_t conn, const struct ble_gatt_error *err, struct ble_gatt_attr *attr, void *arg);

/** Copies an mbuf into `buf` if it fits exactly; returns length or -1. */
static int copy_om(const struct os_mbuf *om, uint8_t *buf, size_t cap)
{
    const uint16_t n = OS_MBUF_PKTLEN(om);
    if (n == 0u || n > cap || os_mbuf_copydata(om, 0, n, buf) != 0) {
        return -1;
    }
    return (int)n;
}

static int on_read_caps(uint16_t conn, const struct ble_gatt_error *err, struct ble_gatt_attr *attr, void *arg)
{
    const int s = (int)(intptr_t)arg;
    uint8_t buf[AB_CAPS_MAX_LEN];
    LOCK();
    if (s_slots[s].st != ST_READ_CAPS || s_slots[s].conn != conn) {
        UNLOCK();
        return 0;
    }
    if (err->status != 0 || attr == NULL) {
        fail_link(s, "caps read failed");
        UNLOCK();
        return 0;
    }
    const int n = copy_om(attr->om, buf, sizeof buf);
    struct ab_caps caps;
    if (n < 0 || !ab_caps_decode(buf, (size_t)n, &caps)) {
        fail_link(s, "caps invalid");
    } else if (caps.node_uid != s_slots[s].uid) {
        /* The authenticated node reports a different UID than the bond was made for. */
        fail_link(s, "caps uid mismatch");
    } else {
        s_slots[s].caps = caps;
        s_slots[s].st = ST_READ_STATE;
        if (ble_gattc_read(conn, s_slots[s].h_state, on_read_state, arg) != 0) {
            fail_link(s, "state read");
        }
    }
    UNLOCK();
    return 0;
}

static int on_read_state(uint16_t conn, const struct ble_gatt_error *err, struct ble_gatt_attr *attr, void *arg)
{
    const int s = (int)(intptr_t)arg;
    LOCK();
    if (s_slots[s].conn != conn || (s_slots[s].st != ST_READ_STATE && s_slots[s].st != ST_READY)) {
        UNLOCK();
        return 0;
    }
    bc_event_t ev = { 0 };
    ev.slot = (int8_t)s;
    ev.uid = s_slots[s].uid;
    if (err->status != 0 || attr == NULL) {
        if (s_slots[s].st == ST_READ_STATE) {
            fail_link(s, "state read failed");
        }
        UNLOCK();
        return 0;
    }
    const int n = copy_om(attr->om, ev.data, sizeof ev.data);
    if (s_slots[s].st == ST_READ_STATE) {
        /* Fully verified: announce the link first, then its state. */
        s_slots[s].st = ST_READY;
        bc_event_t up = { 0 };
        up.type = BC_EV_LINK_UP;
        up.slot = (int8_t)s;
        up.uid = s_slots[s].uid;
        up.caps = s_slots[s].caps;
        ESP_LOGI(TAG, "slot %d ready (node %08lx...)", s, (unsigned long)(s_slots[s].uid >> 32));
        emit(&up);
        if (s_slots[s].bond_idx >= 0) {
            ab_backoff_reset(&s_bond_rt[s_slots[s].bond_idx].bo);
        }
        if (s_slots[s].pairing) {
            finish_pairing(AB_OK);
        }
    }
    if (n > 0) {
        ev.type = BC_EV_FRAME;
        ev.chr = BC_CHR_STATE;
        ev.len = (uint8_t)n;
        ev.rx_mono_ms = now_ms();
        emit(&ev);
    }
    UNLOCK();
    return 0;
}

static int on_subscribed(uint16_t conn, const struct ble_gatt_error *err, struct ble_gatt_attr *attr, void *arg);

/** Writes the next CCCD (telemetry, state, ack) or moves on to reading caps. */
static void subscribe_next(int s)
{
    static const uint8_t notify_on[2] = { 0x01, 0x00 };
    slot_t *sl = &s_slots[s];
    const uint16_t h = sl->sub_step == 0u ? sl->c_tel : sl->sub_step == 1u ? sl->c_state : sl->c_ack;
    if (sl->sub_step >= 3u) {
        sl->st = ST_READ_CAPS;
        if (ble_gattc_read(sl->conn, sl->h_caps, on_read_caps, (void *)(intptr_t)s) != 0) {
            fail_link(s, "caps read");
        }
        return;
    }
    if (ble_gattc_write_flat(sl->conn, h, notify_on, sizeof notify_on, on_subscribed, (void *)(intptr_t)s) != 0) {
        fail_link(s, "subscribe");
    }
}

static int on_subscribed(uint16_t conn, const struct ble_gatt_error *err, struct ble_gatt_attr *attr, void *arg)
{
    (void)attr;
    const int s = (int)(intptr_t)arg;
    LOCK();
    if (s_slots[s].st == ST_SUBSCRIBE && s_slots[s].conn == conn) {
        if (err->status != 0) {
            fail_link(s, "cccd write rejected");
        } else {
            s_slots[s].sub_step++;
            subscribe_next(s);
        }
    }
    UNLOCK();
    return 0;
}

static int on_dsc(uint16_t conn, const struct ble_gatt_error *err, uint16_t chr_val_handle,
                  const struct ble_gatt_dsc *dsc, void *arg)
{
    const int s = (int)(intptr_t)arg;
    LOCK();
    slot_t *sl = &s_slots[s];
    if (sl->st != ST_DISC_DSC || sl->conn != conn) {
        UNLOCK();
        return 0;
    }
    if (err->status == 0 && dsc != NULL) {
        if (ble_uuid_cmp(&dsc->uuid.u, BLE_UUID16_DECLARE(BLE_GATT_DSC_CLT_CFG_UUID16)) == 0) {
            /*
             * NimBLE reports `chr_val_handle` as the START handle of the discovery range, and
             * we discover the whole service in one pass, so it is NOT the owning
             * characteristic. Per the GATT layout, a descriptor belongs to the characteristic
             * whose value handle is the largest one below the descriptor's handle.
             */
            (void)chr_val_handle;
            const uint16_t vals[] = { sl->h_caps, sl->h_tel, sl->h_state, sl->h_cmd, sl->h_ack };
            uint16_t owner = 0u;
            for (size_t i = 0u; i < sizeof vals / sizeof vals[0]; i++) {
                if (vals[i] < dsc->handle && vals[i] > owner) {
                    owner = vals[i];
                }
            }
            if (owner != 0u && owner == sl->h_tel) {
                sl->c_tel = dsc->handle;
            } else if (owner != 0u && owner == sl->h_state) {
                sl->c_state = dsc->handle;
            } else if (owner != 0u && owner == sl->h_ack) {
                sl->c_ack = dsc->handle;
            }
        }
    } else if (err->status == BLE_HS_EDONE) {
        if (sl->c_tel == 0u || sl->c_state == 0u || sl->c_ack == 0u) {
            fail_link(s, "missing CCCD");
        } else {
            sl->st = ST_SUBSCRIBE;
            sl->sub_step = 0u;
            subscribe_next(s);
        }
    } else {
        fail_link(s, "descriptor discovery");
    }
    UNLOCK();
    return 0;
}

static int on_chr(uint16_t conn, const struct ble_gatt_error *err, const struct ble_gatt_chr *chr, void *arg)
{
    const int s = (int)(intptr_t)arg;
    LOCK();
    slot_t *sl = &s_slots[s];
    if (sl->st != ST_DISC_CHR || sl->conn != conn) {
        UNLOCK();
        return 0;
    }
    if (err->status == 0 && chr != NULL) {
        /* Record value handles; require the properties the protocol mandates. */
        if (ble_uuid_cmp(&chr->uuid.u, &UUID_CAPS.u) == 0 && (chr->properties & BLE_GATT_CHR_PROP_READ)) {
            sl->h_caps = chr->val_handle;
        } else if (ble_uuid_cmp(&chr->uuid.u, &UUID_TEL.u) == 0 && (chr->properties & BLE_GATT_CHR_PROP_NOTIFY)) {
            sl->h_tel = chr->val_handle;
        } else if (ble_uuid_cmp(&chr->uuid.u, &UUID_STATE.u) == 0 && (chr->properties & BLE_GATT_CHR_PROP_NOTIFY) &&
                   (chr->properties & BLE_GATT_CHR_PROP_READ)) {
            sl->h_state = chr->val_handle;
        } else if (ble_uuid_cmp(&chr->uuid.u, &UUID_CMD.u) == 0 && (chr->properties & BLE_GATT_CHR_PROP_WRITE)) {
            sl->h_cmd = chr->val_handle;
        } else if (ble_uuid_cmp(&chr->uuid.u, &UUID_ACK.u) == 0 && (chr->properties & BLE_GATT_CHR_PROP_NOTIFY)) {
            sl->h_ack = chr->val_handle;
        }
    } else if (err->status == BLE_HS_EDONE) {
        if (sl->h_caps == 0u || sl->h_tel == 0u || sl->h_state == 0u || sl->h_cmd == 0u || sl->h_ack == 0u) {
            fail_link(s, "missing characteristic");
        } else {
            sl->st = ST_DISC_DSC;
            if (ble_gattc_disc_all_dscs(conn, sl->svc_start, sl->svc_end, on_dsc, arg) != 0) {
                fail_link(s, "dsc discovery");
            }
        }
    } else {
        fail_link(s, "characteristic discovery");
    }
    UNLOCK();
    return 0;
}

static int on_svc(uint16_t conn, const struct ble_gatt_error *err, const struct ble_gatt_svc *svc, void *arg)
{
    const int s = (int)(intptr_t)arg;
    LOCK();
    slot_t *sl = &s_slots[s];
    if (sl->st != ST_DISC_SVC || sl->conn != conn) {
        UNLOCK();
        return 0;
    }
    if (err->status == 0 && svc != NULL) {
        sl->svc_start = svc->start_handle;
        sl->svc_end = svc->end_handle;
    } else if (err->status == BLE_HS_EDONE) {
        if (sl->svc_start == 0u) {
            fail_link(s, "AutoBrew service not found");
        } else {
            sl->st = ST_DISC_CHR;
            if (ble_gattc_disc_all_chrs(conn, sl->svc_start, sl->svc_end, on_chr, arg) != 0) {
                fail_link(s, "chr discovery");
            }
        }
    } else {
        fail_link(s, "service discovery");
    }
    UNLOCK();
    return 0;
}

static int on_mtu(uint16_t conn, const struct ble_gatt_error *err, uint16_t mtu, void *arg)
{
    const int s = (int)(intptr_t)arg;
    LOCK();
    if (s_slots[s].st == ST_MTU && s_slots[s].conn == conn) {
        if (err->status != 0 || mtu < AB_ATT_MTU_MIN) {
            /* Frames are never fragmented or truncated (protocol README §3). */
            fail_link(s, "ATT MTU too small");
        } else {
            s_slots[s].st = ST_DISC_SVC;
            if (ble_gattc_disc_svc_by_uuid(conn, &UUID_SVC.u, on_svc, arg) != 0) {
                fail_link(s, "svc discovery");
            }
        }
    }
    UNLOCK();
    return 0;
}

/**
 * Encryption finished: enforce level 4 and the identity binding before anything else
 * happens on the link.
 */
static void on_enc_change(int s, int status)
{
    slot_t *sl = &s_slots[s];
    struct ble_gap_conn_desc desc;
    if (status != 0) {
        fail_link(s, sl->pairing ? "pairing failed" : "encryption failed (bond lost on node?)");
        return;
    }
    if (ble_gap_conn_find(sl->conn, &desc) != 0) {
        fail_link(s, "conn lookup");
        return;
    }
    if (!desc.sec_state.encrypted || !desc.sec_state.authenticated || !desc.sec_state.bonded ||
        desc.sec_state.key_size != 16u) {
        fail_link(s, "link below security level 4");
        return;
    }
    if (sl->pairing) {
        /* New bond created inside the owner-opened window: record identity -> UID. Any older
         * mapping for this UID or this address is replaced. */
        int i = bond_find_uid(sl->uid);
        const int j = bond_find_addr(&desc.peer_id_addr);
        if (j >= 0 && j != i) {
            memset(&s_bonds[j], 0, sizeof s_bonds[j]);
        }
        if (i < 0) {
            for (int k = 0; k < BC_MAX_BONDS && i < 0; k++) {
                i = s_bonds[k].used ? -1 : k;
            }
        }
        if (i < 0) {
            fail_link(s, "bond map full");
            (void)ble_gap_unpair(&desc.peer_id_addr);
            return;
        }
        s_bonds[i].used = true;
        s_bonds[i].addr = desc.peer_id_addr;
        s_bonds[i].uid = sl->uid;
        ab_backoff_init(&s_bond_rt[i].bo, CONFIG_AB_RECONNECT_BASE_MS, CONFIG_AB_RECONNECT_MAX_MS);
        s_bond_rt[i].next_try_ms = 0;
        if (bonds_save() != ESP_OK) {
            fail_link(s, "bond map persist");
            return;
        }
        sl->bond_idx = i;
    } else {
        /* Reconnect: the authenticated identity must be exactly the bonded one for this UID. */
        if (sl->bond_idx < 0 || ble_addr_cmp(&s_bonds[sl->bond_idx].addr, &desc.peer_id_addr) != 0) {
            fail_link(s, "identity does not match bond map");
            return;
        }
    }
    sl->st = ST_MTU;
    if (ble_gattc_exchange_mtu(sl->conn, on_mtu, (void *)(intptr_t)s) != 0) {
        fail_link(s, "mtu exchange");
    }
}

/* ---------------------------------- GAP -------------------------------------------- */

/** Parses AutoBrew manufacturer data: company 0xFFFF · ver 1 · flags · uid (LE). */
static bool parse_adv(const uint8_t *data, uint8_t len, uint64_t *uid, uint8_t *flags)
{
    struct ble_hs_adv_fields f;
    if (ble_hs_adv_parse_fields(&f, data, len) != 0 || f.mfg_data == NULL || f.mfg_data_len != AB_ADV_MFG_LEN) {
        return false;
    }
    const uint8_t *m = f.mfg_data;
    if ((uint16_t)(m[0] | (m[1] << 8)) != AB_ADV_COMPANY_ID || m[2] != AB_ADV_VERSION) {
        return false;
    }
    *flags = m[3];
    uint64_t v = 0u;
    for (unsigned k = 0; k < 8u; k++) {
        v |= (uint64_t)m[4 + k] << (8u * k);
    }
    *uid = v;
    return true;
}

/** Starts a connection for `uid` (pairing or bonded reconnect). Caller holds the lock. */
static void connect_to(const ble_addr_t *addr, uint64_t uid, bool pairing, int bond_idx)
{
    const int s = slot_free();
    if (s < 0) {
        return;
    }
    if (s_scanning) {
        (void)ble_gap_disc_cancel();
        s_scanning = false;
    }
    memset(&s_slots[s], 0, sizeof s_slots[s]);
    s_slots[s].st = ST_CONNECTING;
    s_slots[s].uid = uid;
    s_slots[s].pairing = pairing;
    s_slots[s].bond_idx = bond_idx;
    const int rc = ble_gap_connect(s_own_addr_type, addr, 10000, NULL, gap_event, (void *)(intptr_t)s);
    if (rc != 0) {
        ESP_LOGW(TAG, "connect failed rc=%d", rc);
        s_slots[s].st = ST_FREE;
        bond_backoff(bond_idx);
        start_scan();
        return;
    }
    if (pairing) {
        s_pair.slot = s;
    }
}

static void handle_disc(const struct ble_gap_disc_desc *d)
{
    uint64_t uid;
    uint8_t flags;
    if (!parse_adv(d->data, d->length_data, &uid, &flags) || any_connecting() || uid_busy(uid)) {
        return;
    }
    if (s_pair.active && s_pair.slot < 0 && uid == s_pair.uid && (flags & AB_ADV_FLAG_PAIRABLE) != 0u) {
        ESP_LOGI(TAG, "pairable advert from target node; connecting");
        connect_to(&d->addr, uid, true, -1);
        return;
    }
    const int b = bond_find_uid(uid);
    if (b >= 0 && now_ms() >= s_bond_rt[b].next_try_ms) {
        /* The advertised UID is only a hint: the identity is verified after encryption. */
        connect_to(&d->addr, uid, false, b);
    }
}

static int gap_event(struct ble_gap_event *event, void *arg)
{
    const int s_arg = (int)(intptr_t)arg;
    int s;
    LOCK();
    switch (event->type) {
    case BLE_GAP_EVENT_DISC:
        handle_disc(&event->disc);
        break;
    case BLE_GAP_EVENT_DISC_COMPLETE:
        s_scanning = false;
        start_scan();
        break;
    case BLE_GAP_EVENT_CONNECT:
        s = s_arg;
        if (s < 0 || s >= BC_MAX_LINKS || s_slots[s].st != ST_CONNECTING) {
            break;
        }
        if (event->connect.status != 0) {
            const int b = s_slots[s].bond_idx;
            s_slots[s].st = ST_FREE;
            if (s_pair.slot == s) {
                s_pair.slot = -1; /* keep the window open; retry on the next advert */
            }
            bond_backoff(b);
            start_scan();
            break;
        }
        s_slots[s].conn = event->connect.conn_handle;
        s_slots[s].st = ST_SECURING;
        /* Bonded: re-encrypt with the stored LTK. Pairing: start LESC passkey pairing. The node
         * also sends a Security Request on connect; if NimBLE already started the procedure for
         * it, EALREADY is expected and fine. */
        {
            const int rc = ble_gap_security_initiate(s_slots[s].conn);
            if (rc != 0 && rc != BLE_HS_EALREADY) {
                fail_link(s, "security initiate");
            }
        }
        start_scan();
        break;
    case BLE_GAP_EVENT_ENC_CHANGE:
        s = slot_by_conn(event->enc_change.conn_handle);
        if (s >= 0 && s_slots[s].st == ST_SECURING) {
            on_enc_change(s, event->enc_change.status);
        }
        break;
    case BLE_GAP_EVENT_PASSKEY_ACTION:
        s = slot_by_conn(event->passkey.conn_handle);
        /* Only inside an owner-opened window, only on the pairing link, only passkey INPUT
         * (we are KeyboardOnly). Anything else - e.g. a bonded node that lost its keys asking to
         * re-pair outside a window - is refused. */
        if (s >= 0 && s_slots[s].pairing && s_pair.active && event->passkey.params.action == BLE_SM_IOACT_INPUT) {
            struct ble_sm_io io = { 0 };
            io.action = BLE_SM_IOACT_INPUT;
            uint32_t pk = 0u;
            for (size_t i = 0; i < 6u; i++) {
                pk = pk * 10u + (uint32_t)(s_pair.passkey[i] - '0');
            }
            io.passkey = pk;
            const int rc = ble_sm_inject_io(event->passkey.conn_handle, &io);
            ab_wipe(&io, sizeof io);
            ab_wipe(&pk, sizeof pk);
            if (rc != 0) {
                fail_link(s, "passkey inject");
            }
        } else if (s >= 0) {
            fail_link(s, "unexpected pairing request");
        }
        break;
    case BLE_GAP_EVENT_REPEAT_PAIRING: {
        /* Peer wants to pair although we hold a bond. Allowed only in this node's window. */
        s = slot_by_conn(event->repeat_pairing.conn_handle);
        struct ble_gap_conn_desc desc;
        if (s >= 0 && s_slots[s].pairing && s_pair.active &&
            ble_gap_conn_find(event->repeat_pairing.conn_handle, &desc) == 0) {
            (void)ble_store_util_delete_peer(&desc.peer_id_addr);
            UNLOCK();
            return BLE_GAP_REPEAT_PAIRING_RETRY;
        }
        UNLOCK();
        return BLE_GAP_REPEAT_PAIRING_IGNORE;
    }
    case BLE_GAP_EVENT_NOTIFY_RX: {
        s = slot_by_conn(event->notify_rx.conn_handle);
        if (s < 0 || s_slots[s].st != ST_READY || event->notify_rx.indication) {
            break; /* nothing is forwarded before the link is fully verified */
        }
        const uint16_t h = event->notify_rx.attr_handle;
        bc_event_t ev = { 0 };
        ev.chr = h == s_slots[s].h_tel ? BC_CHR_TELEMETRY : h == s_slots[s].h_state ? BC_CHR_STATE
                 : h == s_slots[s].h_ack  ? BC_CHR_ACK
                                          : 0u;
        const int n = ev.chr == 0u ? -1 : copy_om(event->notify_rx.om, ev.data, sizeof ev.data);
        if (n > 0) {
            ev.type = BC_EV_FRAME;
            ev.slot = (int8_t)s;
            ev.uid = s_slots[s].uid;
            ev.len = (uint8_t)n;
            ev.rx_mono_ms = now_ms(); /* receive timestamp (requirement: time it was received) */
            emit(&ev);
        }
        break;
    }
    case BLE_GAP_EVENT_DISCONNECT:
        s = slot_by_conn(event->disconnect.conn.conn_handle);
        if (s >= 0) {
            const bool was_ready = s_slots[s].st == ST_READY;
            const int b = s_slots[s].bond_idx;
            if (s_slots[s].pairing) {
                finish_pairing(AB_REASON_PAIRING_FAILED);
            }
            memset(&s_slots[s], 0, sizeof s_slots[s]);
            if (was_ready) {
                bc_event_t ev = { 0 };
                ev.type = BC_EV_LINK_DOWN;
                ev.slot = (int8_t)s;
                emit(&ev);
                ESP_LOGW(TAG, "slot %d lost (reason 0x%x)", s, event->disconnect.reason);
                if (b >= 0) {
                    ab_backoff_reset(&s_bond_rt[b].bo);
                    s_bond_rt[b].next_try_ms = 0; /* node power-cycle: reconnect asap */
                }
            } else {
                bond_backoff(b);
            }
            start_scan();
        }
        break;
    default:
        break;
    }
    UNLOCK();
    return 0;
}

/** (Re)starts a 10 s scan if there is anything to look for. Caller holds the lock. */
static void start_scan(void)
{
    bool want = s_pair.active;
    for (int i = 0; i < BC_MAX_BONDS && !want; i++) {
        want = s_bonds[i].used && !uid_busy(s_bonds[i].uid);
    }
    if (!s_synced || s_scanning || !want || any_connecting() || slot_free() < 0) {
        return;
    }
    struct ble_gap_disc_params p = { 0 };
    p.passive = 1;           /* our data is in the ADV packet; no scan requests needed */
    p.filter_duplicates = 1; /* restarted every 10 s so a returning node is seen again */
    p.itvl = 0x60;           /* 60 ms */
    p.window = 0x30;         /* 30 ms: leaves radio time for Wi-Fi coexistence */
    const int rc = ble_gap_disc(s_own_addr_type, 10000, &p, gap_event, NULL);
    if (rc == 0) {
        s_scanning = true;
    } else if (rc != BLE_HS_EALREADY) {
        ESP_LOGW(TAG, "scan start rc=%d", rc);
    }
}

/* ---------------------------------- host lifecycle --------------------------------- */

static void on_sync(void)
{
    LOCK();
    if (ble_hs_util_ensure_addr(0) != 0 || ble_hs_id_infer_auto(0, &s_own_addr_type) != 0) {
        ESP_LOGE(TAG, "no usable BLE address");
        UNLOCK();
        return;
    }
    s_synced = true;
    bonds_reconcile();
    start_scan();
    UNLOCK();
}

static void on_reset(int reason)
{
    LOCK();
    ESP_LOGW(TAG, "host reset (%d)", reason);
    s_synced = false;
    s_scanning = false;
    UNLOCK();
}

static void host_task(void *param)
{
    (void)param;
    nimble_port_run();
    nimble_port_freertos_deinit();
}

esp_err_t bc_start(bc_event_cb_t cb)
{
    s_cb = cb;
    s_mtx = xSemaphoreCreateRecursiveMutexStatic(&s_mtx_buf);
    if (s_mtx == NULL) {
        return ESP_FAIL;
    }
    s_pair.slot = -1;
    const esp_timer_create_args_t targs = { .callback = on_pair_timeout, .name = "ble_pair" };
    esp_err_t err = esp_timer_create(&targs, &s_pair.timer);
    if (err != ESP_OK) {
        return err;
    }
    bonds_load();
    err = nimble_port_init();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "nimble init: %s", esp_err_to_name(err));
        return err;
    }
    ble_hs_cfg.reset_cb = on_reset;
    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.store_status_cb = ble_store_util_status_rr;
    /* LE Secure Connections only, MITM (passkey entry, we type), bonding, key distribution. */
    ble_hs_cfg.sm_io_cap = BLE_HS_IO_KEYBOARD_ONLY;
    ble_hs_cfg.sm_bonding = 1;
    ble_hs_cfg.sm_mitm = 1;
    ble_hs_cfg.sm_sc = 1;
    ble_hs_cfg.sm_sc_only = 1;
    ble_hs_cfg.sm_our_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_hs_cfg.sm_their_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_store_config_init();
    nimble_port_freertos_init(host_task);
    return ESP_OK;
}

/** ATT write response (or failure) for a command frame: reported with the caller's cookie. */
static int on_write(uint16_t conn, const struct ble_gatt_error *err, struct ble_gatt_attr *attr, void *arg)
{
    (void)conn;
    (void)attr;
    bc_event_t ev = { 0 };
    ev.type = BC_EV_WRITE_DONE;
    ev.cookie = (uint32_t)(uintptr_t)arg;
    ev.status = err->status;
    /* NimBLE reports an ATT Error Response as BLE_HS_ERR_ATT_BASE + code; anything else
     * (timeout, link lost, local error) has no ATT code. The router's retry policy needs
     * the plain ATT code to spot "queue full" (0x11). */
    if (err->status == 0) {
        ev.att_err = 0;
    } else if (err->status > BLE_HS_ERR_ATT_BASE && err->status <= BLE_HS_ERR_ATT_BASE + 0xFF) {
        ev.att_err = err->status - BLE_HS_ERR_ATT_BASE;
    } else {
        ev.att_err = -1;
    }
    emit(&ev);
    return 0;
}

esp_err_t bc_write_command(int slot, uint64_t expected_uid, const uint8_t *frame, size_t len, uint32_t cookie)
{
    if (slot < 0 || slot >= BC_MAX_LINKS || frame == NULL || len == 0u || len > AB_CMD_MAX_LEN) {
        return ESP_ERR_INVALID_ARG;
    }
    LOCK();
    /* Second, independent identity check at the moment of writing (router decided earlier). */
    if (s_slots[slot].st != ST_READY || s_slots[slot].uid != expected_uid) {
        UNLOCK();
        return ESP_ERR_INVALID_STATE;
    }
    struct os_mbuf *om = ble_hs_mbuf_from_flat(frame, (uint16_t)len);
    int rc = om == NULL ? BLE_HS_ENOMEM : 0;
    if (rc == 0) {
        /* Write WITH response: the ATT response tells us the frame was accepted for processing. */
        rc = ble_gattc_write(s_slots[slot].conn, s_slots[slot].h_cmd, om, on_write, (void *)(uintptr_t)cookie);
    }
    UNLOCK();
    return rc == 0 ? ESP_OK : ESP_FAIL;
}

esp_err_t bc_start_pairing(uint64_t uid, const char passkey[7], uint32_t window_ms, uint32_t cookie)
{
    if (passkey == NULL || window_ms == 0u) {
        return ESP_ERR_INVALID_ARG;
    }
    LOCK();
    if (s_pair.active) {
        UNLOCK();
        return ESP_ERR_INVALID_STATE; /* busy */
    }
    if (!s_synced) {
        UNLOCK();
        return ESP_ERR_INVALID_STATE;
    }
    /* Re-pairing a bonded-but-absent node: forget the old bond so a fresh LESC pairing runs. */
    const int b = bond_find_uid(uid);
    if (b >= 0 && !uid_busy(uid)) {
        bond_forget(b);
    }
    memcpy(s_pair.passkey, passkey, 7u);
    s_pair.passkey[6] = '\0';
    s_pair.uid = uid;
    s_pair.cookie = cookie;
    s_pair.slot = -1;
    s_pair.active = true;
    const esp_err_t err = esp_timer_start_once(s_pair.timer, (uint64_t)window_ms * 1000u);
    if (err != ESP_OK) {
        s_pair.active = false;
        ab_wipe(s_pair.passkey, sizeof s_pair.passkey);
        UNLOCK();
        return err;
    }
    if (s_scanning) {
        (void)ble_gap_disc_cancel(); /* restart so duplicates of the target are reported */
        s_scanning = false;
    }
    start_scan();
    UNLOCK();
    ESP_LOGI(TAG, "pairing window open for %lu ms", (unsigned long)window_ms);
    return ESP_OK;
}

bool bc_is_ready(uint64_t uid)
{
    bool ready = false;
    LOCK();
    for (int i = 0; i < BC_MAX_LINKS; i++) {
        ready = ready || (s_slots[i].st == ST_READY && s_slots[i].uid == uid);
    }
    UNLOCK();
    return ready;
}

esp_err_t bc_refresh_state(int slot)
{
    if (slot < 0 || slot >= BC_MAX_LINKS) {
        return ESP_ERR_INVALID_ARG;
    }
    LOCK();
    int rc = -1;
    if (s_slots[slot].st == ST_READY) {
        rc = ble_gattc_read(s_slots[slot].conn, s_slots[slot].h_state, on_read_state, (void *)(intptr_t)slot);
    }
    UNLOCK();
    return rc == 0 ? ESP_OK : ESP_FAIL;
}

void bc_disconnect(int slot)
{
    if (slot < 0 || slot >= BC_MAX_LINKS) {
        return;
    }
    LOCK();
    if (s_slots[slot].st != ST_FREE && s_slots[slot].st != ST_CONNECTING) {
        (void)ble_gap_terminate(s_slots[slot].conn, BLE_ERR_REM_USER_CONN_TERM);
    }
    UNLOCK();
}
