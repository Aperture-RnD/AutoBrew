/*
 * ab_cmd_proc.h - AutoBrew node command processing (protocol README section 5).
 *
 * Pure C11, host- and ztest-tested. Given the raw bytes written to the Command
 * characteristic, it runs the normative processing order:
 *
 *   1. Link       - enforced by the BLE stack before we ever see the bytes (LESC level 4
 *                   attribute permissions); see src/ble.c.
 *   2. Decode     - ab_cmd_decode(): header, exact length, reserved bytes, type, ranges.
 *   3. Target     - target_uid must equal this node's UID (else wrong_target).
 *   4. Replay     - ab_cmd_replay_check(): NEW continue / DUPLICATE re-send last ack /
 *                   STALE reject `replay`.
 *   5. Capability - output/channel exists, rule thresholds inside the channel kind's
 *                   range, level only where the driver supports it.
 *   6. Mode       - setOutput only in MANUAL (else wrong_mode).
 *   7. Persist    - last_seq / last_cmd_id (and the resulting config) are written to flash
 *                   BEFORE applying, so a reset mid-apply can never run a command twice.
 *   8. Apply      - through the control engine (ab_ctrl), which re-evaluates rules in AUTO
 *                   and re-drives the indicators.
 *   9. Ack        - always carries the node's resulting control state, even on rejection.
 *
 * Nothing is applied unless every check passes.
 */
#ifndef AB_CMD_PROC_H
#define AB_CMD_PROC_H

#include "ab_ctrl.h"

#ifdef __cplusplus
extern "C" {
#endif

/** Everything the node persists about commands and configuration (one record). */
struct ab_persist_rec {
	uint32_t last_seq;        /* seq of the last ACCEPTED command, 0 = none */
	uint8_t last_cmd_id[16];  /* its cmd_id */
	struct ab_ctrl_cfg cfg;   /* rules + report interval after that command */
};

/**
 * Durable write of a record. Must return 0 only once the record is on flash.
 * A non-zero return makes the command fail with `internal` and nothing is applied.
 */
typedef int (*ab_persist_fn)(const struct ab_persist_rec *rec, void *user);

/** Command processor state. */
struct ab_cmd_proc {
	uint64_t own_uid;
	uint32_t last_seq;
	uint8_t last_cmd_id[16];
	bool have_last_ack;      /* RAM copy of the last applied ack (lost on reboot) */
	struct ab_ack last_ack;
	struct ab_ctrl *ctrl;
	ab_persist_fn persist;
	void *persist_user;
	uint32_t n_rejected;     /* diagnostics */
	uint32_t n_dropped;      /* frames too malformed to address an ack to */
};

/** Side effects the caller (Zephyr glue) must carry out after ab_cmd_process(). */
struct ab_cmd_effects {
	bool send_ack;          /* notify `ack` on the Ack characteristic */
	bool state_changed;     /* also notify a fresh State frame */
	bool interval_changed;  /* re-arm the telemetry timer */
	uint8_t identify_s;     /* > 0: blink the identify pattern for this many seconds */
	uint8_t type;           /* decoded command type (0 if not decodable), for logs */
	uint32_t seq;           /* decoded seq, for logs */
};

/** Initialises the processor from the persisted counters. */
void ab_cmd_proc_init(struct ab_cmd_proc *p, uint64_t own_uid, uint32_t last_seq, const uint8_t last_cmd_id[16],
		      struct ab_ctrl *ctrl, ab_persist_fn persist, void *persist_user);

/**
 * Processes one written command frame. Fills `ack` (valid only if fx->send_ack) and `fx`.
 * Frames whose fixed part cannot be read, or with seq 0, cannot be addressed and are
 * dropped without an ack (the gateway times out and reports it).
 */
void ab_cmd_process(struct ab_cmd_proc *p, const uint8_t *buf, size_t len, struct ab_ack *ack,
		    struct ab_cmd_effects *fx);

#ifdef __cplusplus
}
#endif

#endif /* AB_CMD_PROC_H */
