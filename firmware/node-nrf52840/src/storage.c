/*
 * storage.c - persistent node state on the Zephyr settings subsystem (NVS backend, the
 * `storage_partition` of the board's flash map):
 *
 *   ab/rec  AB_PERSIST_LEN bytes: last accepted command seq + cmd_id and the cloud
 *           configuration (rules, report interval); CRC-protected (ab_persist_*).
 *   ab/pk   4 bytes LE: the device's static pairing passkey (ADR-0006), generated on the
 *           device with the CSPRNG at first boot. Never compiled in, never logged.
 *
 * BLE bond keys are stored by the Bluetooth host under bt/ in the same backend.
 * Security note: the nRF52840 flash is not encrypted and APPROTECT is not enabled in the
 * course release (UF2 bootloader, no SWD), so anyone with physical access can read these.
 * See README "Security posture".
 */
#include <errno.h>
#include <string.h>

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/random/random.h>
#include <zephyr/settings/settings.h>
#include <zephyr/sys/byteorder.h>

#include "app.h"

LOG_MODULE_REGISTER(ab_storage, LOG_LEVEL_INF);

static struct ab_persist_rec loaded_rec;
static bool have_rec;
static bool rec_corrupt;
static uint32_t loaded_pk;
static bool have_pk;

/** Settings load callback for the "ab" subtree. Validates sizes before reading. */
static int ab_settings_set(const char *name, size_t len, settings_read_cb read_cb, void *cb_arg)
{
	const char *next;
	ssize_t rd;

	if (settings_name_steq(name, "rec", &next) && next == NULL) {
		uint8_t buf[AB_PERSIST_LEN];

		if (len != sizeof(buf)) {
			rec_corrupt = true;
			return 0; /* ignore, report config_invalid; never read past our buffer */
		}
		rd = read_cb(cb_arg, buf, sizeof(buf));
		if (rd != (ssize_t)sizeof(buf) || !ab_persist_decode(buf, sizeof(buf), &loaded_rec)) {
			rec_corrupt = true;
			have_rec = false;
			return 0;
		}
		have_rec = true;
		return 0;
	}
	if (settings_name_steq(name, "pk", &next) && next == NULL) {
		uint8_t buf[4];

		if (len != sizeof(buf)) {
			return 0;
		}
		rd = read_cb(cb_arg, buf, sizeof(buf));
		if (rd == (ssize_t)sizeof(buf)) {
			uint32_t v = sys_get_le32(buf);
			if (v <= AB_PASSKEY_MAX) {
				loaded_pk = v;
				have_pk = true;
			}
		}
		return 0;
	}
	return -ENOENT;
}

SETTINGS_STATIC_HANDLER_DEFINE(ab, "ab", NULL, ab_settings_set, NULL, NULL);

int storage_init(void)
{
	int err = settings_subsys_init();

	if (err != 0) {
		LOG_ERR("settings init failed (%d)", err);
	}
	return err;
}

bool storage_get_rec(struct ab_persist_rec *rec, bool *corrupt)
{
	*corrupt = rec_corrupt;
	if (!have_rec) {
		return false;
	}
	*rec = loaded_rec;
	return true;
}

int storage_save_rec(const struct ab_persist_rec *rec, void *user)
{
	uint8_t buf[AB_PERSIST_LEN];
	size_t n;
	int err;

	ARG_UNUSED(user);
	n = ab_persist_encode(rec, buf, sizeof(buf));
	if (n != sizeof(buf)) {
		return -EINVAL;
	}
	/* settings_save_one() returns once NVS has written (and CRC'd) the entry. */
	err = settings_save_one("ab/rec", buf, n);
	if (err != 0) {
		LOG_ERR("persist failed (%d)", err);
	}
	return err;
}

/** ab_rand32_fn backed by the Zephyr CSPRNG (nRF52840 RNG / CryptoCell entropy). */
static int csrand32(uint32_t *out, void *user)
{
	ARG_UNUSED(user);
	return sys_csrand_get(out, sizeof(*out));
}

int storage_get_or_create_passkey(uint32_t *passkey)
{
	uint8_t buf[4];
	uint32_t pk = 0u;
	int err;

	if (have_pk) {
		*passkey = loaded_pk;
		return 0;
	}
	err = ab_passkey_generate(csrand32, NULL, &pk);
	if (err != 0) {
		LOG_ERR("passkey generation failed (%d)", err);
		return -EIO;
	}
	sys_put_le32(pk, buf);
	err = settings_save_one("ab/pk", buf, sizeof(buf));
	memset(buf, 0, sizeof(buf));
	if (err != 0) {
		LOG_ERR("passkey persist failed (%d)", err);
		return err;
	}
	loaded_pk = pk;
	have_pk = true;
	*passkey = pk;
	LOG_INF("device passkey generated (read it with 'autobrew label' on the USB console)");
	return 0;
}
