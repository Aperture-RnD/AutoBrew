/*
 * shell_cmds.c - provisioning commands on the USB CDC-ACM console.
 *
 * Reaching this shell requires PHYSICAL access to the node (USB cable). That is the same
 * trust level as reading the printed label, which is why `autobrew label` may show the
 * pairing passkey here and nowhere else (it is never logged, never sent over BLE).
 *
 *   autobrew label        node ID + pairing passkey (needed to add and pair the node)
 *   autobrew status       bond / pairing-window state
 *   autobrew unpair       delete the gateway bond (local bond reset, ADR-0006); reboots
 *   autobrew sim fault <ch> on|off   simulator builds only: inject a sensor fault
 */
#include <stdlib.h>
#include <string.h>

#include <zephyr/kernel.h>
#include <zephyr/shell/shell.h>
#include <zephyr/sys/reboot.h>

#include "app.h"

/** Prints node ID and passkey (physical-access provisioning only). */
static int cmd_label(const struct shell *sh, size_t argc, char **argv)
{
	char id[AB_NODE_ID_STR_LEN];
	uint32_t pk = 0u;
	int err;

	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	(void)snprintk(id, sizeof(id), AB_NODE_ID_FMT, (unsigned long long)app_uid());
	err = storage_get_or_create_passkey(&pk);
	if (err != 0) {
		shell_error(sh, "passkey unavailable (%d)", err);
		return err;
	}
	shell_print(sh, "node id : %s", id);
	shell_print(sh, "passkey : %06u", (unsigned int)pk);
	pk = 0u;
	return 0;
}

static int cmd_status(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	shell_print(sh, "bonded         : %s", ble_is_bonded() ? "yes" : "no");
	shell_print(sh, "pairing window : %s", ble_pairing_window_open() ? "open" : "closed");
	return 0;
}

/** Local bond reset: deletes the bond, then reboots so the boot pairing window opens. */
static int cmd_unpair(const struct shell *sh, size_t argc, char **argv)
{
	int err;

	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	err = ble_unpair_all();
	if (err != 0) {
		shell_error(sh, "unpair failed (%d)", err);
		return err;
	}
	shell_print(sh, "bond deleted; rebooting (pairing window opens for %u s)",
		    (unsigned int)AB_PAIRING_BOOT_WINDOW_S);
	k_sleep(K_MSEC(200));
	sys_reboot(SYS_REBOOT_COLD);
	return 0;
}

#if defined(CONFIG_AUTOBREW_SENSORS_SIM)
static int cmd_sim_fault(const struct shell *sh, size_t argc, char **argv)
{
	char *end = NULL;
	unsigned long ch;
	bool on;

	if (argc != 3) {
		shell_error(sh, "usage: autobrew sim fault <ch> on|off");
		return -EINVAL;
	}
	ch = strtoul(argv[1], &end, 10);
	if (end == argv[1] || *end != '\0' || ch >= AB_MAX_CHANNELS) {
		shell_error(sh, "bad channel");
		return -EINVAL;
	}
	if (strcmp(argv[2], "on") == 0) {
		on = true;
	} else if (strcmp(argv[2], "off") == 0) {
		on = false;
	} else {
		shell_error(sh, "expected on|off");
		return -EINVAL;
	}
	return sensors_sim_set_fault((uint8_t)ch, on);
}

SHELL_STATIC_SUBCMD_SET_CREATE(sub_sim, SHELL_CMD_ARG(fault, NULL, "<ch> on|off", cmd_sim_fault, 3, 0),
			       SHELL_SUBCMD_SET_END);
#endif

SHELL_STATIC_SUBCMD_SET_CREATE(sub_autobrew,
			       SHELL_CMD(label, NULL, "Show node ID and pairing passkey", cmd_label),
			       SHELL_CMD(status, NULL, "Show bond and pairing state", cmd_status),
			       SHELL_CMD(unpair, NULL, "Delete the gateway bond and reboot", cmd_unpair),
#if defined(CONFIG_AUTOBREW_SENSORS_SIM)
			       SHELL_CMD(sim, &sub_sim, "Simulator controls", NULL),
#endif
			       SHELL_SUBCMD_SET_END);

SHELL_CMD_REGISTER(autobrew, &sub_autobrew, "AutoBrew node provisioning", NULL);
