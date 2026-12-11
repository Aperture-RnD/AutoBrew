/*
 * ab_ctrl.c - AutoBrew node control engine. See ab_ctrl.h for the invariants.
 *
 * Device control lives here and is deliberately small and explicit: every path that can
 * change an indicator ends in drive_all(), and every rule decision goes through the one
 * shared reference implementation ab_rule_eval() from autobrew_protocol.h (identical to
 * evaluateRule() in shared/, checked against the same test vectors).
 */
#include "ab_ctrl.h"

/** Bit helper for the u16 fault field (bit index from the AB_FAULT_TABLE). */
static uint16_t fault_bit(uint8_t bit)
{
	return (uint16_t)(1u << bit);
}

/** Faults that only the engine latches; everything else is derived per sample/drive. */
static const uint16_t LATCHABLE = (uint16_t)((1u << AB_FAULT_BIT_LINK_LOSS_FALLBACK) |
					     (1u << AB_FAULT_BIT_WATCHDOG_RESET) |
					     (1u << AB_FAULT_BIT_CONFIG_INVALID) |
					     (1u << AB_FAULT_BIT_LOW_BATTERY));

/** Sensor fault bits a sample may carry. */
static const uint16_t SAMPLE_BITS = (uint16_t)((1u << AB_FAULT_BIT_SENSOR_FAULT) |
					       (1u << AB_FAULT_BIT_SENSOR_OUT_OF_RANGE));

/** Checks the capabilities are usable by the engine (ids and channel indices match their slots). */
bool ab_ctrl_caps_usable(const struct ab_caps *caps)
{
	if (caps == NULL || !ab_caps_valid(caps)) {
		return false;
	}
	/* Direct indexing (rules[id], ch[ch]) needs dense, ordered indices. */
	for (uint8_t i = 0u; i < caps->n_channels; i++) {
		if (caps->channels[i].ch != i) {
			return false;
		}
	}
	for (uint8_t i = 0u; i < caps->n_outputs; i++) {
		if (caps->outputs[i].id != i) {
			return false;
		}
	}
	return true;
}

/** Checks one rule against the capabilities: output and channel exist, thresholds in range. */
enum ab_reason ab_ctrl_rule_check(const struct ab_caps *caps, const struct ab_rule *ru)
{
	uint8_t unit;
	int32_t lo;
	int32_t hi;

	if (ru->output >= caps->n_outputs || ru->ch >= caps->n_channels) {
		return AB_REASON_UNSUPPORTED;
	}
	if (!ab_channel_kind_info(caps->channels[ru->ch].kind, &unit, &lo, &hi)) {
		return AB_REASON_UNSUPPORTED;
	}
	/*
	 * Only the thresholds the trigger uses are range-checked; the unused one is 0 by
	 * ab_rule_valid() and may legitimately lie outside a kind's range (e.g. SG).
	 */
	if (ru->trigger != AB_TRIGGER_BELOW && (ru->high_e4 < lo || ru->high_e4 > hi)) {
		return AB_REASON_OUT_OF_RANGE;
	}
	if (ru->trigger != AB_TRIGGER_ABOVE && (ru->low_e4 < lo || ru->low_e4 > hi)) {
		return AB_REASON_OUT_OF_RANGE;
	}
	return AB_OK;
}

/** True if every byte of a rule slot is zero (unused slots must be). */
static bool rule_is_zero(const struct ab_rule *ru)
{
	return ru->output == 0u && ru->ch == 0u && ru->trigger == 0u && ru->enabled == 0u && ru->low_e4 == 0 &&
	       ru->high_e4 == 0 && ru->hysteresis_e4 == 0;
}

/** Checks a whole saved configuration (interval, every rule) before it is loaded. */
bool ab_ctrl_cfg_valid(const struct ab_caps *caps, const struct ab_ctrl_cfg *cfg)
{
	if (cfg->report_interval_s < AB_REPORT_INTERVAL_MIN_S || cfg->report_interval_s > AB_REPORT_INTERVAL_MAX_S) {
		return false;
	}
	if ((cfg->rule_mask & (uint8_t)~((1u << caps->n_outputs) - 1u)) != 0u) {
		return false; /* rule for an output this node does not have */
	}
	for (uint8_t i = 0u; i < AB_MAX_OUTPUTS; i++) {
		const struct ab_rule *ru = &cfg->rules[i];
		if ((cfg->rule_mask & (1u << i)) == 0u) {
			if (!rule_is_zero(ru)) {
				return false;
			}
			continue;
		}
		if (ru->output != i || !ab_rule_valid(ru) || ab_ctrl_rule_check(caps, ru) != AB_OK) {
			return false;
		}
	}
	return true;
}

/**
 * Drives every physical indicator to its logical state. Driving all of them (not just
 * the changed ones) is idempotent and self-heals a GPIO that was disturbed.
 * Any driver error sets output_fault until a later pass succeeds completely.
 */
static void drive_all(struct ab_ctrl *c)
{
	bool fault = false;

	if (c->drive == NULL) {
		return;
	}
	for (uint8_t i = 0u; i < c->caps->n_outputs; i++) {
		if (c->drive(i, c->out_state[i], c->drive_user) != 0) {
			fault = true;
		}
	}
	c->output_fault = fault;
}

/** Latest reading of channel `ch`, or NULL if no sample yet / unknown channel. */
static const struct ab_channel *reading_of(const struct ab_ctrl *c, uint8_t ch)
{
	if (!c->have_sample || ch >= c->n_ch) {
		return NULL; /* ab_rule_eval() treats NULL as faulted: indicator ON (fail-loud) */
	}
	return &c->ch[ch];
}

/**
 * AUTO-mode rule pass. For each indicator:
 *   no rule         -> OFF
 *   rule            -> ab_rule_eval(rule, latest reading, current state)
 * ab_rule_eval() itself implements disabled -> OFF, fault/missing -> ON, trigger -> ON,
 * cleared by >= hysteresis -> OFF, otherwise hold.
 */
static bool eval_rules(struct ab_ctrl *c)
{
	bool changed = false;

	for (uint8_t i = 0u; i < c->caps->n_outputs; i++) {
		uint8_t next = AB_OUTPUT_OFF;
		if ((c->cfg.rule_mask & (1u << i)) != 0u) {
			const struct ab_rule *ru = &c->cfg.rules[i];
			next = ab_rule_eval(ru, reading_of(c, ru->ch), c->out_state[i]);
		}
		if (next != c->out_state[i]) {
			c->out_state[i] = next;
			changed = true;
		}
	}
	return changed;
}

/** Starts the control engine in AUTO with the saved (or default) rules; false if caps are unusable. */
bool ab_ctrl_init(struct ab_ctrl *c, const struct ab_caps *caps, const struct ab_ctrl_cfg *cfg,
		  const struct ab_ctrl_cfg *defaults, uint32_t link_loss_timeout_ms, int64_t now_ms,
		  ab_drive_fn drive, void *drive_user)
{
	memset(c, 0, sizeof(*c));
	if (!ab_ctrl_caps_usable(caps)) {
		return false;
	}
	c->caps = caps;
	c->mode = AB_MODE_AUTO; /* invariant 5: always boot in AUTO */
	c->drive = drive;
	c->drive_user = drive_user;
	c->link_loss_timeout_ms = link_loss_timeout_ms;
	c->link_up = false;
	c->link_down_since_ms = now_ms;

	if (cfg != NULL && ab_ctrl_cfg_valid(caps, cfg)) {
		c->cfg = *cfg;
	} else {
		if (cfg != NULL) {
			/* Stored config failed validation: never run on it, report it. */
			c->latched_faults |= fault_bit(AB_FAULT_BIT_CONFIG_INVALID);
		}
		if (defaults != NULL && ab_ctrl_cfg_valid(caps, defaults)) {
			c->cfg = *defaults;
		} else {
			c->latched_faults |= fault_bit(AB_FAULT_BIT_CONFIG_INVALID);
			c->cfg.report_interval_s = AB_REPORT_INTERVAL_MIN_S;
			c->cfg.rule_mask = 0u;
		}
	}
	/* No sample yet: rules see a missing channel, so ruled indicators start ON. */
	(void)eval_rules(c);
	drive_all(c);
	return true;
}

/**
 * Takes a new set of readings. Invalid readings become faulted channels (fail-loud), then
 * AUTO mode re-evaluates the rules. Returns true if an indicator changed.
 */
bool ab_ctrl_on_sample(struct ab_ctrl *c, const struct ab_channel *chs, uint8_t n, uint16_t sample_faults)
{
	uint16_t faults = (uint16_t)(sample_faults & SAMPLE_BITS);

	if (c->caps == NULL) {
		return false;
	}
	/*
	 * Store one reading per capability channel, in caps order. A missing or malformed
	 * reading becomes a FAULT channel: the rule then turns its indicator on (fail-loud)
	 * rather than keeping a stale "all fine".
	 */
	for (uint8_t i = 0u; i < c->caps->n_channels; i++) {
		const struct ab_channel_cap *cap = &c->caps->channels[i];
		struct ab_channel fault = { cap->ch, cap->kind, cap->unit, AB_CH_FAULT, 0 };
		bool ok = i < n && chs != NULL && chs[i].ch == cap->ch && chs[i].kind == cap->kind &&
			  chs[i].unit == cap->unit && ab_channel_valid(&chs[i]);
		c->ch[i] = ok ? chs[i] : fault;
		if (c->ch[i].status != AB_CH_OK) {
			faults |= fault_bit(AB_FAULT_BIT_SENSOR_FAULT);
		}
	}
	c->n_ch = c->caps->n_channels;
	c->have_sample = true;
	c->sample_faults = faults;
	return ab_ctrl_evaluate(c);
}

/**
 * AUTOMATIC CONTROL: in AUTO, applies each indicator's alert rule (with hysteresis) to the
 * latest reading and drives the indicator. In MANUAL the user's states are kept.
 */
bool ab_ctrl_evaluate(struct ab_ctrl *c)
{
	bool changed = false;

	if (c->caps == NULL) {
		return false;
	}
	if (c->mode == AB_MODE_AUTO) {
		changed = eval_rules(c);
	}
	/* MANUAL: hold the override; still re-drive so a disturbed GPIO is corrected. */
	drive_all(c);
	return changed;
}

/** Switches AUTO / MANUAL. Returning to AUTO re-applies the rules at once (sensor-based control). */
bool ab_ctrl_set_mode(struct ab_ctrl *c, uint8_t mode)
{
	bool changed;

	if (c->caps == NULL || mode > AB_MODE_MANUAL) {
		return false;
	}
	changed = c->mode != mode;
	c->mode = mode;
	/* Entering AUTO hands the indicators straight back to the rules. */
	if (ab_ctrl_evaluate(c)) {
		changed = true;
	}
	return changed;
}

/** MANUAL override of one indicator (the command processor has already checked mode and id). */
bool ab_ctrl_set_output(struct ab_ctrl *c, uint8_t id, uint8_t state)
{
	bool changed;

	/* Defense in depth: the command processor already enforced these. */
	if (c->caps == NULL || c->mode != AB_MODE_MANUAL || id >= c->caps->n_outputs || state > AB_OUTPUT_ON) {
		return false;
	}
	changed = c->out_state[id] != state;
	c->out_state[id] = state;
	drive_all(c);
	return changed;
}

/** Replaces one indicator's alert rule; in AUTO the new rule takes effect immediately. */
bool ab_ctrl_set_rule(struct ab_ctrl *c, const struct ab_rule *ru)
{
	if (c->caps == NULL || !ab_rule_valid(ru) || ab_ctrl_rule_check(c->caps, ru) != AB_OK) {
		return false;
	}
	c->cfg.rules[ru->output] = *ru;
	c->cfg.rule_mask = (uint8_t)(c->cfg.rule_mask | (1u << ru->output));
	(void)ab_ctrl_evaluate(c);
	return true; /* the rule set itself changed, so state is always re-reported */
}

/** Sets how often telemetry is sent (already validated by the command checks). */
void ab_ctrl_set_report_interval(struct ab_ctrl *c, uint16_t interval_s)
{
	if (interval_s >= AB_REPORT_INTERVAL_MIN_S && interval_s <= AB_REPORT_INTERVAL_MAX_S) {
		c->cfg.report_interval_s = interval_s;
	}
}

/**
 * Link supervision: after the gateway link has been down for the timeout while in MANUAL,
 * the node falls back to AUTO on its own and latches link_loss_fallback.
 */
bool ab_ctrl_link_tick(struct ab_ctrl *c, bool link_up, int64_t now_ms)
{
	if (c->caps == NULL) {
		return false;
	}
	if (link_up) {
		c->link_up = true;
		return false;
	}
	if (c->link_up) {
		/* Falling edge: start the link-loss timer now. */
		c->link_up = false;
		c->link_down_since_ms = now_ms;
	}
	/*
	 * Fallback: a manual override (e.g. "buzzer off") must not outlive the owner's ability
	 * to see the node. Revert to AUTO and tell the cloud why (latched until the owner sends
	 * a setMode, so the event is visible even after the link returns).
	 */
	if (c->mode == AB_MODE_MANUAL && now_ms - c->link_down_since_ms >= (int64_t)c->link_loss_timeout_ms) {
		c->latched_faults |= fault_bit(AB_FAULT_BIT_LINK_LOSS_FALLBACK);
		(void)ab_ctrl_set_mode(c, AB_MODE_AUTO);
		return true;
	}
	return false;
}

/** Latches a fault flag (for example a watchdog reset at boot). */
void ab_ctrl_latch_fault(struct ab_ctrl *c, uint8_t bit)
{
	if (bit < 16u && (LATCHABLE & fault_bit(bit)) != 0u) {
		c->latched_faults |= fault_bit(bit);
	}
}

/** Clears a latched fault flag. */
void ab_ctrl_clear_fault(struct ab_ctrl *c, uint8_t bit)
{
	if (bit < 16u) {
		c->latched_faults = (uint16_t)(c->latched_faults & (uint16_t)~fault_bit(bit));
	}
}

/** Current fault flags: latched, from the last sample, and output faults. */
uint16_t ab_ctrl_faults(const struct ab_ctrl *c)
{
	uint16_t f = (uint16_t)(c->latched_faults | c->sample_faults);

	if (c->output_fault) {
		f |= fault_bit(AB_FAULT_BIT_OUTPUT_FAULT);
	}
	return (uint16_t)(f & AB_FAULT_MASK_ALL);
}

/** Copies the reported indicator states (in id order); returns how many. */
uint8_t ab_ctrl_outputs(const struct ab_ctrl *c, struct ab_output *out)
{
	if (c->caps == NULL) {
		return 0u;
	}
	for (uint8_t i = 0u; i < c->caps->n_outputs; i++) {
		/* level 0: the indicator drivers are on/off only (dimming not supported). */
		out[i] = (struct ab_output){ i, c->caps->outputs[i].kind, c->out_state[i], 0u };
	}
	return c->caps->n_outputs;
}

/** Copies the installed rules (in output order); returns how many. */
uint8_t ab_ctrl_rules(const struct ab_ctrl *c, struct ab_rule *out)
{
	uint8_t n = 0u;

	for (uint8_t i = 0u; i < AB_MAX_OUTPUTS; i++) {
		if ((c->cfg.rule_mask & (1u << i)) != 0u) {
			out[n++] = c->cfg.rules[i];
		}
	}
	return n;
}

/** Fills the device-reported state part of a command ack (faults, mode, indicators, rules). */
void ab_ctrl_fill_ack(const struct ab_ctrl *c, struct ab_ack *a)
{
	a->faults = ab_ctrl_faults(c);
	a->mode = c->mode;
	a->n_outputs = ab_ctrl_outputs(c, a->outputs);
	a->n_rules = ab_ctrl_rules(c, a->rules);
}

/** Fills a full state frame for the gateway. */
void ab_ctrl_fill_state(const struct ab_ctrl *c, uint64_t uid, uint32_t cmd_seq, const uint8_t fw[3],
			struct ab_state *s)
{
	memset(s, 0, sizeof(*s));
	s->node_uid = uid;
	s->cmd_seq = cmd_seq;
	s->faults = ab_ctrl_faults(c);
	s->report_interval_s = c->cfg.report_interval_s;
	s->mode = c->mode;
	s->n_outputs = ab_ctrl_outputs(c, s->outputs);
	s->n_rules = ab_ctrl_rules(c, s->rules);
	s->fw_major = fw[0];
	s->fw_minor = fw[1];
	s->fw_patch = fw[2];
}

/** Fills a telemetry frame from the latest sample; false if there is no sample yet. */
bool ab_ctrl_fill_telemetry(const struct ab_ctrl *c, uint64_t uid, uint32_t seq, uint16_t sample_age_ms,
			    struct ab_telemetry *t)
{
	if (c->caps == NULL || !c->have_sample) {
		return false;
	}
	memset(t, 0, sizeof(*t));
	t->node_uid = uid;
	t->seq = seq;
	t->sample_age_ms = sample_age_ms;
	t->faults = ab_ctrl_faults(c);
	t->mode = c->mode;
	t->n_channels = c->n_ch;
	for (uint8_t i = 0u; i < c->n_ch; i++) {
		t->channels[i] = c->ch[i];
	}
	t->n_outputs = ab_ctrl_outputs(c, t->outputs);
	return true;
}
