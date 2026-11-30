/*
 * ble.c - AutoBrew GATT peripheral (firmware/protocol/README.md sections 1, 2, 9;
 * ADR-0006 rev. 2).
 *
 * Link security, layered (every layer independently):
 *   1. Kconfig: LE Secure Connections only (CONFIG_BT_SMP_SC_ONLY), MITM enforced,
 *      bonding required, at most one bond and one connection.
 *   2. Attribute permissions: every AutoBrew characteristic and every CCCD requires
 *      security level 4 (BT_GATT_PERM_*_LESC); the stack answers anything less with
 *      Insufficient Authentication/Encryption before our callbacks run.
 *   3. Callbacks re-check that the caller's connection is at level 4 (defense in depth).
 *   4. Pairing is possible only inside a bounded pairing window:
 *        - boot window: an UNBONDED node opens it for AB_PAIRING_BOOT_WINDOW_S (120 s)
 *          after every reset (the button-less path: plug in, pair from the web app);
 *        - it closes on the first successful bond or after AB_PAIRING_MAX_FAILURES (3)
 *          failed attempts, and then stays locked until the next reset.
 *      Outside the window the node is not bondable and pairing_accept() refuses.
 *   5. Passkey entry with the device's static random label passkey; node IO capability
 *      DisplayOnly (passkey_display callback only), gateway KeyboardOnly. The passkey is
 *      never logged.
 *   6. Once bonded, the node advertises with the filter accept list (only the bonded
 *      gateway may connect or scan). An unbonded node whose window closed stops
 *      advertising entirely.
 *   7. A connection that has not reached level 4 within CONFIG_AUTOBREW_SECURITY_TIMEOUT_S
 *      is dropped, so an attacker cannot squat on the single connection slot.
 */
#include <errno.h>
#include <string.h>

#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/gatt.h>
#include <zephyr/bluetooth/hci.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/byteorder.h>

#include "app.h"

LOG_MODULE_REGISTER(ab_ble, LOG_LEVEL_INF);

/* ---- UUIDs (protocol README section 2) --------------------------------------------- */

static const struct bt_uuid_128 uuid_svc = BT_UUID_INIT_128(AB_UUID128_LE(AB_UUID16_SERVICE));
static const struct bt_uuid_128 uuid_caps = BT_UUID_INIT_128(AB_UUID128_LE(AB_UUID16_CAPS));
static const struct bt_uuid_128 uuid_tlm = BT_UUID_INIT_128(AB_UUID128_LE(AB_UUID16_TELEMETRY));
static const struct bt_uuid_128 uuid_state = BT_UUID_INIT_128(AB_UUID128_LE(AB_UUID16_STATE));
static const struct bt_uuid_128 uuid_cmd = BT_UUID_INIT_128(AB_UUID128_LE(AB_UUID16_COMMAND));
static const struct bt_uuid_128 uuid_ack = BT_UUID_INIT_128(AB_UUID128_LE(AB_UUID16_ACK));

/* ---- connection / pairing state ---------------------------------------------------- */

static struct bt_conn *cur_conn;        /* the single connection, referenced */
static K_MUTEX_DEFINE(conn_lock);
static uint32_t label_passkey;          /* never logged */
static atomic_t window_open;            /* pairing window */
static atomic_t pairing_locked;         /* 3 failures: locked until reset */
static atomic_t pair_failures;

static void window_close_fn(struct k_work *w);
static K_WORK_DELAYABLE_DEFINE(window_work, window_close_fn);
static void sec_timeout_fn(struct k_work *w);
static K_WORK_DELAYABLE_DEFINE(sec_work, sec_timeout_fn);
static void adv_restart_fn(struct k_work *w);
static K_WORK_DEFINE(adv_work, adv_restart_fn);

/** True if `conn` is our current connection and it runs at security level 4. */
static bool conn_authenticated(struct bt_conn *conn)
{
	return conn != NULL && bt_conn_get_security(conn) >= BT_SECURITY_L4;
}

/* ---- GATT callbacks --------------------------------------------------------------- */

/** Capabilities read: encoded on demand from the node's caps. */
static ssize_t read_caps(struct bt_conn *conn, const struct bt_gatt_attr *attr, void *buf, uint16_t len,
			 uint16_t offset)
{
	uint8_t frame[AB_CAPS_MAX_LEN];
	size_t n;

	if (!conn_authenticated(conn)) {
		return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
	}
	n = app_encode_caps(frame, sizeof(frame));
	if (n == 0u) {
		return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
	}
	return bt_gatt_attr_read(conn, attr, buf, len, offset, frame, (uint16_t)n);
}

/** State read: always the current control state (never cached). */
static ssize_t read_state(struct bt_conn *conn, const struct bt_gatt_attr *attr, void *buf, uint16_t len,
			  uint16_t offset)
{
	uint8_t frame[AB_STATE_MAX_LEN];
	size_t n;

	if (!conn_authenticated(conn)) {
		return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
	}
	n = app_encode_state(frame, sizeof(frame));
	if (n == 0u) {
		return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
	}
	return bt_gatt_attr_read(conn, attr, buf, len, offset, frame, (uint16_t)n);
}

/**
 * Command write (write WITH response only). This runs in the Bluetooth RX thread, so it
 * does only cheap structural checks and copies the frame into the main thread's bounded
 * queue; full validation (protocol README section 5) happens in ab_cmd_process().
 * A successful ATT write response means "accepted for processing"; the result arrives as
 * an Ack notification.
 */
static ssize_t write_cmd(struct bt_conn *conn, const struct bt_gatt_attr *attr, const void *buf, uint16_t len,
			 uint16_t offset, uint8_t flags)
{
	int err;

	ARG_UNUSED(attr);
	if (!conn_authenticated(conn)) {
		return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
	}
	/* No write-without-response, no long/prepared writes: frames fit one PDU. */
	if ((flags & (BT_GATT_WRITE_FLAG_CMD | BT_GATT_WRITE_FLAG_PREPARE)) != 0u) {
		return BT_GATT_ERR(BT_ATT_ERR_WRITE_NOT_PERMITTED);
	}
	if (offset != 0u) {
		return BT_GATT_ERR(BT_ATT_ERR_INVALID_OFFSET);
	}
	if (len < AB_CMD_FIXED_LEN || len > AB_CMD_MAX_LEN) {
		return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
	}
	err = app_submit_cmd(buf, len);
	if (err == -ENOMEM) {
		/* Queue full: tell the gateway now so it can back off and retry. */
		return BT_GATT_ERR(BT_ATT_ERR_INSUFFICIENT_RESOURCES);
	}
	if (err != 0) {
		return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
	}
	return (ssize_t)len;
}

/** CCC change log (subscription state is tracked by the stack per bond). */
static void ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
	ARG_UNUSED(attr);
	LOG_DBG("ccc %u", value);
}

/*
 * GATT table. Attribute index (used for notifications):
 *   0 service | 1 caps chrc, 2 caps value | 3 tlm chrc, 4 tlm value, 5 tlm ccc |
 *   6 state chrc, 7 state value, 8 state ccc | 9 cmd chrc, 10 cmd value |
 *   11 ack chrc, 12 ack value, 13 ack ccc
 * Every value and CCC needs LESC level 4 (BT_GATT_PERM_*_LESC).
 */
#define CCC_PERM (BT_GATT_PERM_READ_LESC | BT_GATT_PERM_WRITE_LESC)

BT_GATT_SERVICE_DEFINE(ab_svc, BT_GATT_PRIMARY_SERVICE(&uuid_svc),
		       BT_GATT_CHARACTERISTIC(&uuid_caps.uuid, BT_GATT_CHRC_READ, BT_GATT_PERM_READ_LESC, read_caps,
					      NULL, NULL),
		       BT_GATT_CHARACTERISTIC(&uuid_tlm.uuid, BT_GATT_CHRC_NOTIFY, BT_GATT_PERM_NONE, NULL, NULL, NULL),
		       BT_GATT_CCC(ccc_changed, CCC_PERM),
		       BT_GATT_CHARACTERISTIC(&uuid_state.uuid, BT_GATT_CHRC_READ | BT_GATT_CHRC_NOTIFY,
					      BT_GATT_PERM_READ_LESC, read_state, NULL, NULL),
		       BT_GATT_CCC(ccc_changed, CCC_PERM),
		       BT_GATT_CHARACTERISTIC(&uuid_cmd.uuid, BT_GATT_CHRC_WRITE, BT_GATT_PERM_WRITE_LESC, NULL,
					      write_cmd, NULL),
		       BT_GATT_CHARACTERISTIC(&uuid_ack.uuid, BT_GATT_CHRC_NOTIFY, BT_GATT_PERM_NONE, NULL, NULL, NULL),
		       BT_GATT_CCC(ccc_changed, CCC_PERM), );

#define ATTR_TLM   (&ab_svc.attrs[4])
#define ATTR_STATE (&ab_svc.attrs[7])
#define ATTR_ACK   (&ab_svc.attrs[12])

/**
 * Notifies `len` bytes on `attr` to the current connection if it is authenticated,
 * subscribed and its MTU fits the frame (frames are never truncated or fragmented).
 * Returns 0, -ENOTCONN, -EAGAIN (not subscribed), -EMSGSIZE (MTU too small) or the stack
 * error.
 */
static int notify(const struct bt_gatt_attr *attr, const uint8_t *buf, size_t len)
{
	struct bt_conn *conn = NULL;
	int err;

	(void)k_mutex_lock(&conn_lock, K_FOREVER);
	if (cur_conn != NULL) {
		conn = bt_conn_ref(cur_conn);
	}
	(void)k_mutex_unlock(&conn_lock);
	if (conn == NULL) {
		return -ENOTCONN;
	}
	if (!conn_authenticated(conn)) {
		err = -ENOTCONN;
	} else if (!bt_gatt_is_subscribed(conn, attr, BT_GATT_CCC_NOTIFY)) {
		err = -EAGAIN;
	} else if ((size_t)bt_gatt_get_mtu(conn) < len + 3u) {
		err = -EMSGSIZE;
	} else {
		err = bt_gatt_notify(conn, attr, buf, (uint16_t)len);
	}
	bt_conn_unref(conn);
	return err;
}

int ble_notify_telemetry(const uint8_t *buf, size_t len)
{
	return notify(ATTR_TLM, buf, len);
}

int ble_notify_state(const uint8_t *buf, size_t len)
{
	return notify(ATTR_STATE, buf, len);
}

int ble_notify_ack(const uint8_t *buf, size_t len)
{
	return notify(ATTR_ACK, buf, len);
}

/* ---- bonds / accept list ---------------------------------------------------------- */

static void count_bond(const struct bt_bond_info *info, void *user)
{
	ARG_UNUSED(info);
	(*(int *)user)++;
}

bool ble_is_bonded(void)
{
	int n = 0;

	bt_foreach_bond(BT_ID_DEFAULT, count_bond, &n);
	return n > 0;
}

bool ble_pairing_window_open(void)
{
	return atomic_get(&window_open) != 0;
}

/** Adds a bonded identity to the controller's filter accept list. */
static void accept_bond(const struct bt_bond_info *info, void *user)
{
	int err = bt_le_filter_accept_list_add(&info->addr);

	ARG_UNUSED(user);
	if (err != 0) {
		LOG_ERR("accept list add failed (%d)", err);
	}
}

/** Rebuilds the accept list from the bond store. Advertising must be stopped. */
static int rebuild_accept_list(void)
{
	int err = bt_le_filter_accept_list_clear();

	if (err != 0) {
		LOG_ERR("accept list clear failed (%d)", err);
		return err;
	}
	bt_foreach_bond(BT_ID_DEFAULT, accept_bond, NULL);
	return 0;
}

int ble_unpair_all(void)
{
	int err = bt_unpair(BT_ID_DEFAULT, BT_ADDR_LE_ANY);

	if (err != 0) {
		LOG_ERR("unpair failed (%d)", err);
	}
	return err;
}

/* ---- advertising ------------------------------------------------------------------ */

static uint8_t mfg[AB_ADV_MFG_LEN];

/**
 * Manufacturer data (protocol README section 9):
 * company u16 (0xFFFF test ID) · adv_ver u8 · flags u8 (bit 0 PAIRABLE) · node_uid u64.
 */
static void build_mfg(void)
{
	sys_put_le16(AB_ADV_COMPANY_ID, &mfg[0]);
	mfg[2] = AB_ADV_VERSION;
	mfg[3] = ble_pairing_window_open() ? AB_ADV_FLAG_PAIRABLE : 0u;
	sys_put_le64(app_uid(), &mfg[4]);
}

static const struct bt_data ad[] = {
	BT_DATA_BYTES(BT_DATA_FLAGS, (BT_LE_AD_GENERAL | BT_LE_AD_NO_BREDR)),
	BT_DATA(BT_DATA_MANUFACTURER_DATA, mfg, sizeof(mfg)),
};

/* Scan response: the 128-bit service UUID and the generic device name (no UID in name). */
static const struct bt_data sd[] = {
	BT_DATA_BYTES(BT_DATA_UUID128_ALL, AB_UUID128_LE(AB_UUID16_SERVICE)),
	BT_DATA(BT_DATA_NAME_COMPLETE, CONFIG_BT_DEVICE_NAME, sizeof(CONFIG_BT_DEVICE_NAME) - 1),
};

/**
 * (Re)starts advertising according to the pairing state:
 *   window open            -> connectable, anyone may connect (pairing needs the passkey)
 *   bonded, window closed  -> connectable through the filter accept list only
 *   unbonded, window closed-> not advertising (nobody could pair or connect anyway)
 */
static void adv_restart(void)
{
	struct bt_le_adv_param param = BT_LE_ADV_PARAM_INIT(BT_LE_ADV_OPT_CONN, BT_GAP_ADV_FAST_INT_MIN_2,
							     BT_GAP_ADV_FAST_INT_MAX_2, NULL);
	bool open = ble_pairing_window_open();
	bool bonded = ble_is_bonded();
	int err;

	(void)bt_le_adv_stop();
	(void)k_mutex_lock(&conn_lock, K_FOREVER);
	if (cur_conn != NULL) {
		(void)k_mutex_unlock(&conn_lock);
		return; /* single connection in use; restarted when it is recycled */
	}
	(void)k_mutex_unlock(&conn_lock);

	if (!open && !bonded) {
		LOG_INF("unbonded and pairing window closed: not advertising (reset to pair)");
		return;
	}
	if (!open) {
		if (rebuild_accept_list() != 0) {
			return; /* fail closed: never advertise unfiltered when we should filter */
		}
		param.options |= BT_LE_ADV_OPT_FILTER_CONN | BT_LE_ADV_OPT_FILTER_SCAN_REQ;
	}
	build_mfg();
	err = bt_le_adv_start(&param, ad, ARRAY_SIZE(ad), sd, ARRAY_SIZE(sd));
	if (err != 0) {
		LOG_ERR("advertising start failed (%d)", err);
		return;
	}
	LOG_INF("advertising (%s)", open ? "pairing window" : "accept list");
}

static void adv_restart_fn(struct k_work *w)
{
	ARG_UNUSED(w);
	adv_restart();
}

/* ---- pairing window --------------------------------------------------------------- */

/** Closes the pairing window: not bondable any more, advertising switches mode. */
static void window_close(const char *why)
{
	if (atomic_cas(&window_open, 1, 0)) {
		bt_set_bondable(false);
		LOG_INF("pairing window closed (%s)", why);
		(void)k_work_submit(&adv_work);
	}
}

static void window_close_fn(struct k_work *w)
{
	ARG_UNUSED(w);
	window_close("timeout");
}

/** Opens the boot window if the node is unbonded and pairing is not locked. */
static void window_open_boot(void)
{
	if (ble_is_bonded() || atomic_get(&pairing_locked) != 0) {
		bt_set_bondable(false);
		return;
	}
	bt_set_bondable(true);
	atomic_set(&window_open, 1);
	(void)k_work_schedule(&window_work, K_SECONDS(AB_PAIRING_BOOT_WINDOW_S));
	LOG_INF("pairing window open for %u s", (unsigned int)AB_PAIRING_BOOT_WINDOW_S);
}

/* ---- SMP callbacks ---------------------------------------------------------------- */

/**
 * DisplayOnly: the "display" is the printed label. The stack hands us the passkey it is
 * using (ours); there is nothing to show and it must never be logged.
 */
static void auth_passkey_display(struct bt_conn *conn, unsigned int passkey)
{
	ARG_UNUSED(conn);
	ARG_UNUSED(passkey);
}

static void auth_cancel(struct bt_conn *conn)
{
	ARG_UNUSED(conn);
	LOG_INF("pairing cancelled");
}

/** Gate: pairing requests are refused outside the window (and when locked). */
static enum bt_security_err auth_pairing_accept(struct bt_conn *conn, const struct bt_conn_pairing_feat *const feat)
{
	ARG_UNUSED(conn);
	ARG_UNUSED(feat);
	if (!ble_pairing_window_open() || atomic_get(&pairing_locked) != 0) {
		LOG_WRN("pairing request refused: window closed");
		return BT_SECURITY_ERR_PAIR_NOT_ALLOWED;
	}
	return BT_SECURITY_ERR_SUCCESS;
}

#if defined(CONFIG_BT_APP_PASSKEY)
/** Supplies the static label passkey for this pairing (ADR-0006). */
static uint32_t auth_app_passkey(struct bt_conn *conn)
{
	ARG_UNUSED(conn);
	return label_passkey;
}
#endif

static struct bt_conn_auth_cb auth_cb = {
	.passkey_display = auth_passkey_display,
	.cancel = auth_cancel,
	.pairing_accept = auth_pairing_accept,
#if defined(CONFIG_BT_APP_PASSKEY)
	.app_passkey = auth_app_passkey,
#endif
};

/** Bond created: close the window, then (after disconnect) advertise to the bond only. */
static void auth_pairing_complete(struct bt_conn *conn, bool bonded)
{
	if (!bonded) {
		/* BT_BONDING_REQUIRED should prevent this; never keep an unbonded session. */
		LOG_WRN("pairing without bond: disconnecting");
		(void)bt_conn_disconnect(conn, BT_HCI_ERR_AUTH_FAIL);
		return;
	}
	LOG_INF("bonded with gateway");
	atomic_set(&pair_failures, 0);
	window_close("bonded");
	(void)k_work_cancel_delayable(&window_work);
}

/** Counts failures; the third one locks pairing until the next reset. */
static void auth_pairing_failed(struct bt_conn *conn, enum bt_security_err reason)
{
	atomic_val_t n = atomic_inc(&pair_failures) + 1;

	LOG_WRN("pairing failed (reason %d, attempt %d)", (int)reason, (int)n);
	if (n >= (atomic_val_t)AB_PAIRING_MAX_FAILURES) {
		atomic_set(&pairing_locked, 1);
		window_close("too many failures, locked until reset");
		(void)k_work_cancel_delayable(&window_work);
	}
	(void)bt_conn_disconnect(conn, BT_HCI_ERR_AUTH_FAIL);
}

static struct bt_conn_auth_info_cb auth_info_cb = {
	.pairing_complete = auth_pairing_complete,
	.pairing_failed = auth_pairing_failed,
};

/* ---- connection callbacks --------------------------------------------------------- */

static void on_connected(struct bt_conn *conn, uint8_t err)
{
	int rc;

	if (err != 0u) {
		LOG_WRN("connection failed (0x%02x)", err);
		(void)k_work_submit(&adv_work);
		return;
	}
	(void)k_mutex_lock(&conn_lock, K_FOREVER);
	if (cur_conn == NULL) {
		cur_conn = bt_conn_ref(conn);
	}
	(void)k_mutex_unlock(&conn_lock);
	LOG_INF("connected");
	/* Ask for level 4 right away (security request); drop the link if it never gets there. */
	(void)k_work_schedule(&sec_work, K_SECONDS(CONFIG_AUTOBREW_SECURITY_TIMEOUT_S));
	rc = bt_conn_set_security(conn, BT_SECURITY_L4);
	if (rc != 0) {
		/* The central may already be starting encryption; the timeout still guards us. */
		LOG_WRN("security request failed (%d)", rc);
	}
}

static void on_disconnected(struct bt_conn *conn, uint8_t reason)
{
	LOG_INF("disconnected (0x%02x)", reason);
	(void)k_work_cancel_delayable(&sec_work);
	(void)k_mutex_lock(&conn_lock, K_FOREVER);
	if (cur_conn == conn) {
		bt_conn_unref(cur_conn);
		cur_conn = NULL;
	}
	(void)k_mutex_unlock(&conn_lock);
	app_link_changed(false);
}

/** The connection object is free again: safe to restart advertising. */
static void on_recycled(void)
{
	(void)k_work_submit(&adv_work);
}

/**
 * Link becomes "up" for the control engine only with LESC level 4 on a bonded link.
 * Anything less is not our gateway.
 */
static void on_security_changed(struct bt_conn *conn, bt_security_t level, enum bt_security_err err)
{
	struct bt_conn_info info;

	if (err != BT_SECURITY_ERR_SUCCESS || level < BT_SECURITY_L4) {
		LOG_WRN("security failed (level %d, err %d): disconnecting", (int)level, (int)err);
		(void)bt_conn_disconnect(conn, BT_HCI_ERR_AUTH_FAIL);
		return;
	}
	if (bt_conn_get_info(conn, &info) != 0 || (info.security.flags & BT_SECURITY_FLAG_SC) == 0u) {
		LOG_WRN("link is not LE Secure Connections: disconnecting");
		(void)bt_conn_disconnect(conn, BT_HCI_ERR_AUTH_FAIL);
		return;
	}
	(void)k_work_cancel_delayable(&sec_work);
	LOG_INF("link authenticated (LESC level 4)");
	app_link_changed(true);
}

BT_CONN_CB_DEFINE(ab_conn_cb) = {
	.connected = on_connected,
	.disconnected = on_disconnected,
	.recycled = on_recycled,
	.security_changed = on_security_changed,
};

/** Drops a connection that did not authenticate in time. */
static void sec_timeout_fn(struct k_work *w)
{
	struct bt_conn *conn = NULL;

	ARG_UNUSED(w);
	(void)k_mutex_lock(&conn_lock, K_FOREVER);
	if (cur_conn != NULL) {
		conn = bt_conn_ref(cur_conn);
	}
	(void)k_mutex_unlock(&conn_lock);
	if (conn == NULL) {
		return;
	}
	if (!conn_authenticated(conn)) {
		LOG_WRN("no LESC level 4 within %d s: disconnecting", CONFIG_AUTOBREW_SECURITY_TIMEOUT_S);
		(void)bt_conn_disconnect(conn, BT_HCI_ERR_AUTH_FAIL);
	}
	bt_conn_unref(conn);
}

/* ---- start ------------------------------------------------------------------------ */

int ble_start(uint32_t passkey)
{
	int err;

	if (passkey > AB_PASSKEY_MAX) {
		return -EINVAL;
	}
	label_passkey = passkey;
#if !defined(CONFIG_BT_APP_PASSKEY)
	/* Older API: register the static passkey with the SMP layer. */
	err = bt_passkey_set(passkey);
	if (err != 0) {
		LOG_ERR("passkey set failed (%d)", err);
		return err;
	}
#endif
	err = bt_conn_auth_cb_register(&auth_cb);
	if (err != 0) {
		LOG_ERR("auth cb register failed (%d)", err);
		return err;
	}
	err = bt_conn_auth_info_cb_register(&auth_info_cb);
	if (err != 0) {
		LOG_ERR("auth info cb register failed (%d)", err);
		return err;
	}
	window_open_boot();
	adv_restart();
	return 0;
}
