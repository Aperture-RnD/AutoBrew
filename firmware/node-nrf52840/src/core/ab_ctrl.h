/*
 * ab_ctrl.h - AutoBrew node control engine (monitor-only, ADR-0007).
 *
 * Pure C11, no Zephyr dependency, so it is unit-tested on the host (tests/host) and
 * under ztest (tests/core). It owns the node's CONTROL STATE:
 *   - mode (auto | manual),
 *   - the logical state of every indicator output,
 *   - one alert rule per indicator (ab_rule, evaluated with ab_rule_eval()),
 *   - the report interval,
 *   - fault flags (sensor, output, link-loss fallback, watchdog, config).
 *
 * Device-control invariants enforced here, whatever the cloud asks for:
 *   1. In AUTO, every indicator is driven ONLY by its alert rule and the latest reading.
 *      No rule -> off. Rule + faulted/missing channel -> ON (fail-loud, ADR-0007).
 *   2. In MANUAL, indicators hold the state last set by setOutput (manual override).
 *   3. Losing the authenticated gateway link for longer than the link-loss timeout
 *      while in MANUAL reverts to AUTO and raises link_loss_fallback, so an alert that
 *      was silenced cannot stay silenced while nobody can see the dashboard.
 *   4. After every change the physical indicators are re-driven through the `drive`
 *      hook; a driver error raises output_fault (reported, never hidden).
 *   5. The node always boots in AUTO (a manual silence never survives a reset).
 *
 * Thread safety: none here. The Zephyr glue (src/node_state.c) serializes every call
 * with one mutex.
 */
#ifndef AB_CTRL_H
#define AB_CTRL_H

#include "autobrew_protocol.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Hook that sets one physical indicator. Returns 0 on success or a negative errno.
 * Called with the control lock held; must not block for long.
 */
typedef int (*ab_drive_fn)(uint8_t output_id, uint8_t state, void *user);

/** Persisted, cloud-configurable part of the control state. */
struct ab_ctrl_cfg {
	uint16_t report_interval_s;            /* AB_REPORT_INTERVAL_MIN_S..MAX_S */
	uint8_t rule_mask;                     /* bit i set: rules[i] is the rule of output i */
	struct ab_rule rules[AB_MAX_OUTPUTS];  /* indexed by output id; rules[i].output == i */
};

/** Control engine state. Initialise with ab_ctrl_init(); treat fields as read-only. */
struct ab_ctrl {
	const struct ab_caps *caps; /* what this node has; output ids are 0..n_outputs-1 */
	uint8_t mode;               /* enum ab_mode */
	uint16_t latched_faults;    /* link_loss_fallback, watchdog_reset, config_invalid */
	uint16_t sample_faults;     /* sensor_fault / sensor_out_of_range of the last sample */
	bool output_fault;          /* last drive pass reported an error */
	bool have_sample;
	uint8_t n_ch;
	struct ab_channel ch[AB_MAX_CHANNELS]; /* latest reading per channel */
	uint8_t out_state[AB_MAX_OUTPUTS];     /* logical (reported) indicator state */
	struct ab_ctrl_cfg cfg;

	ab_drive_fn drive;
	void *drive_user;

	/* Link-loss supervision (protocol README section 7). */
	bool link_up;
	int64_t link_down_since_ms;
	uint32_t link_loss_timeout_ms;
};

/**
 * Validates caps for use by the engine: ab_caps_valid() plus output ids that equal their
 * index (0..n_outputs-1) and channel indices that equal their position, so rules can be
 * indexed directly.
 */
bool ab_ctrl_caps_usable(const struct ab_caps *caps);

/**
 * Validates a configuration against the node's capabilities: interval in range, and every
 * rule present in rule_mask is ab_rule_valid(), targets an existing output equal to its
 * slot, references an existing channel, and uses thresholds inside that channel kind's
 * plausible range. Absent rule slots must be all-zero.
 */
bool ab_ctrl_cfg_valid(const struct ab_caps *caps, const struct ab_ctrl_cfg *cfg);

/**
 * Checks one rule against the capabilities (output exists, channel exists, thresholds the
 * trigger uses lie inside the channel kind's range). Returns AB_OK, AB_REASON_UNSUPPORTED
 * (unknown output/channel) or AB_REASON_OUT_OF_RANGE. `ru` must be ab_rule_valid().
 */
enum ab_reason ab_ctrl_rule_check(const struct ab_caps *caps, const struct ab_rule *ru);

/**
 * Initialises the engine in AUTO with every indicator off, then drives the indicators.
 * If `cfg` is NULL or invalid, `defaults` is used and, when `cfg` was non-NULL but
 * invalid, config_invalid is latched. `defaults` must be valid (checked; if not, an empty
 * rule set with the minimum interval is used and config_invalid is latched).
 * Returns false if caps are unusable (the engine is then inert).
 */
bool ab_ctrl_init(struct ab_ctrl *c, const struct ab_caps *caps, const struct ab_ctrl_cfg *cfg,
		  const struct ab_ctrl_cfg *defaults, uint32_t link_loss_timeout_ms, int64_t now_ms,
		  ab_drive_fn drive, void *drive_user);

/**
 * Stores a new sample (channels from the sensor HAL plus its sensor fault bits), then in
 * AUTO re-evaluates every alert rule and re-drives the indicators.
 * Channels must be ab_channel_valid() and match the caps; invalid entries are replaced by
 * a faulted channel (fail-loud) and sensor_fault is raised.
 * Returns true if any reported indicator state changed.
 */
bool ab_ctrl_on_sample(struct ab_ctrl *c, const struct ab_channel *chs, uint8_t n, uint16_t sample_faults);

/**
 * AUTO only: evaluates every indicator's alert rule against the latest reading and drives
 * the indicators. No-op (except re-driving) in MANUAL. Returns true if a state changed.
 */
bool ab_ctrl_evaluate(struct ab_ctrl *c);

/** Sets the mode. Entering AUTO re-evaluates rules immediately. Returns true if changed. */
bool ab_ctrl_set_mode(struct ab_ctrl *c, uint8_t mode);

/**
 * Manual override of one indicator. Caller (command processor) must already have checked
 * that the node is in MANUAL and that `id` exists. Returns true if the state changed.
 */
bool ab_ctrl_set_output(struct ab_ctrl *c, uint8_t id, uint8_t state);

/** Installs (replaces) the rule of output ru->output; AUTO re-evaluates. ru pre-checked. */
bool ab_ctrl_set_rule(struct ab_ctrl *c, const struct ab_rule *ru);

/** Sets the report interval (pre-validated by ab_cmd_validate()). */
void ab_ctrl_set_report_interval(struct ab_ctrl *c, uint16_t interval_s);

/**
 * Link supervision, called on every connection change and periodically.
 * `link_up` means an authenticated (LESC level 4) connection to the bonded gateway.
 * If the link has been down for >= link_loss_timeout_ms while in MANUAL: revert to AUTO,
 * latch link_loss_fallback, re-evaluate. Returns true if the mode was reverted.
 */
bool ab_ctrl_link_tick(struct ab_ctrl *c, bool link_up, int64_t now_ms);

/** Latches a fault bit (e.g. watchdog_reset at boot). Unknown bits are ignored. */
void ab_ctrl_latch_fault(struct ab_ctrl *c, uint8_t bit);

/** Clears a latched fault bit (link_loss_fallback is cleared by an accepted setMode). */
void ab_ctrl_clear_fault(struct ab_ctrl *c, uint8_t bit);

/** Current fault flags: latched | sample | output_fault. Always within AB_FAULT_MASK_ALL. */
uint16_t ab_ctrl_faults(const struct ab_ctrl *c);

/** Fills the reported output records (count returned) in id order. */
uint8_t ab_ctrl_outputs(const struct ab_ctrl *c, struct ab_output *out);

/** Fills the rule records present (count returned) in output order. */
uint8_t ab_ctrl_rules(const struct ab_ctrl *c, struct ab_rule *out);

/** Fills the control part of an ack (faults, mode, outputs, rules). */
void ab_ctrl_fill_ack(const struct ab_ctrl *c, struct ab_ack *a);

/** Fills a state frame. fw = {major, minor, patch}. */
void ab_ctrl_fill_state(const struct ab_ctrl *c, uint64_t uid, uint32_t cmd_seq, const uint8_t fw[3],
			struct ab_state *s);

/**
 * Fills a telemetry frame from the latest sample. Returns false if no sample exists yet.
 */
bool ab_ctrl_fill_telemetry(const struct ab_ctrl *c, uint64_t uid, uint32_t seq, uint16_t sample_age_ms,
			    struct ab_telemetry *t);

#ifdef __cplusplus
}
#endif

#endif /* AB_CTRL_H */
