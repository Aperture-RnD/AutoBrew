/*
 * ab_cmd_proc.c - AutoBrew node command processing. The numbered steps below match the
 * normative order in firmware/protocol/README.md section 5 and ab_cmd_proc.h.
 */
#include "ab_cmd_proc.h"

/** Starts the command processor from the counters saved in flash (replay protection survives resets). */
void ab_cmd_proc_init(struct ab_cmd_proc *p, uint64_t own_uid, uint32_t last_seq, const uint8_t last_cmd_id[16],
		      struct ab_ctrl *ctrl, ab_persist_fn persist, void *persist_user)
{
	memset(p, 0, sizeof(*p));
	p->own_uid = own_uid;
	p->last_seq = last_seq;
	if (last_cmd_id != NULL) {
		memcpy(p->last_cmd_id, last_cmd_id, sizeof(p->last_cmd_id));
	}
	p->ctrl = ctrl;
	p->persist = persist;
	p->persist_user = persist_user;
}

/**
 * True if the 40-byte fixed part is present and the header is a v1 command header, i.e.
 * cmd_id and seq can be trusted enough to address a rejection ack to them.
 */
static bool fixed_part_readable(const uint8_t *buf, size_t len)
{
	return buf != NULL && len >= AB_CMD_FIXED_LEN && buf[0] == AB_PROTO_VERSION && buf[1] == AB_MSG_CMD &&
	       buf[2] == 0u && buf[3] == 0u;
}

/** Builds an ack for `cmd` with the node's CURRENT control state (after any apply). */
static void build_ack(const struct ab_cmd_proc *p, const struct ab_cmd *cmd, uint8_t reason, struct ab_ack *ack)
{
	memset(ack, 0, sizeof(*ack));
	ack->node_uid = p->own_uid;
	memcpy(ack->cmd_id, cmd->cmd_id, sizeof(ack->cmd_id));
	ack->seq = cmd->seq;
	ack->result = reason == AB_OK ? AB_RESULT_APPLIED : AB_RESULT_REJECTED;
	ack->reason = reason;
	ab_ctrl_fill_ack(p->ctrl, ack);
}

/**
 * Step 5 + 6: checks that need the node's own capabilities and mode.
 * Returns AB_OK or the reject reason. Pure check: changes nothing.
 */
static enum ab_reason check_against_node(const struct ab_cmd_proc *p, const struct ab_cmd *cmd)
{
	const struct ab_caps *caps = p->ctrl->caps;

	switch (cmd->type) {
	case AB_CMD_SET_OUTPUT:
		if (cmd->p.set_output.output >= caps->n_outputs) {
			return AB_REASON_UNSUPPORTED; /* no such indicator on this node */
		}
		if (cmd->p.set_output.level != 0u) {
			/* Indicator drivers are on/off only; never claim a level we can't show. */
			return AB_REASON_UNSUPPORTED;
		}
		/* Step 6: a manual override is only meaningful (and allowed) in MANUAL. */
		if (p->ctrl->mode != AB_MODE_MANUAL) {
			return AB_REASON_WRONG_MODE;
		}
		return AB_OK;
	case AB_CMD_SET_RULE:
		return ab_ctrl_rule_check(caps, &cmd->p.set_rule);
	case AB_CMD_SET_MODE:
	case AB_CMD_SET_REPORT_INTERVAL:
	case AB_CMD_IDENTIFY:
	case AB_CMD_REQUEST_STATE:
		return AB_OK; /* ranges fully checked by ab_cmd_validate() */
	default:
		return AB_REASON_UNSUPPORTED;
	}
}

/**
 * Step 8: applies an already fully validated and persisted command through the control
 * engine. Every indicator change is made by ab_ctrl, which re-drives the GPIOs.
 */
static void apply(struct ab_cmd_proc *p, const struct ab_cmd *cmd, struct ab_cmd_effects *fx)
{
	struct ab_ctrl *c = p->ctrl;

	switch (cmd->type) {
	case AB_CMD_SET_MODE:
		/*
		 * An explicit owner decision about the mode also acknowledges a previous
		 * link-loss fallback, so the flag is cleared here (and only here).
		 */
		ab_ctrl_clear_fault(c, AB_FAULT_BIT_LINK_LOSS_FALLBACK);
		(void)ab_ctrl_set_mode(c, cmd->p.set_mode.mode);
		fx->state_changed = true;
		break;
	case AB_CMD_SET_OUTPUT:
		(void)ab_ctrl_set_output(c, cmd->p.set_output.output, cmd->p.set_output.state);
		fx->state_changed = true;
		break;
	case AB_CMD_SET_RULE:
		(void)ab_ctrl_set_rule(c, &cmd->p.set_rule);
		fx->state_changed = true;
		break;
	case AB_CMD_SET_REPORT_INTERVAL:
		ab_ctrl_set_report_interval(c, cmd->p.set_report_interval.interval_s);
		fx->state_changed = true;
		fx->interval_changed = true;
		break;
	case AB_CMD_IDENTIFY:
		fx->identify_s = cmd->p.identify.duration_s;
		break;
	case AB_CMD_REQUEST_STATE:
		fx->state_changed = true; /* the caller re-notifies State */
		break;
	default:
		break; /* unreachable: rejected by check_against_node() */
	}
}

/**
 * COMMAND HANDLING: processes one command written by the gateway, in a fixed order: decode,
 * target node ID, replay counter, capability, mode, persist, apply. Fills the ack with the
 * node's resulting state so the cloud shows what the node really did.
 */
void ab_cmd_process(struct ab_cmd_proc *p, const uint8_t *buf, size_t len, struct ab_ack *ack,
		    struct ab_cmd_effects *fx)
{
	struct ab_cmd cmd;
	enum ab_reason reason;
	struct ab_persist_rec rec;

	memset(fx, 0, sizeof(*fx));
	memset(ack, 0, sizeof(*ack));
	if (p->ctrl == NULL || p->ctrl->caps == NULL) {
		p->n_dropped++;
		return;
	}

	/* Step 2: structural decode. */
	reason = ab_cmd_decode(buf, len, &cmd);
	fx->type = cmd.type;
	fx->seq = cmd.seq;
	if (!fixed_part_readable(buf, len) || cmd.seq == 0u) {
		/* Cannot address an ack (and the gateway rejects acks with seq 0). */
		p->n_dropped++;
		return;
	}
	fx->send_ack = true;
	if (reason != AB_OK) {
		p->n_rejected++;
		build_ack(p, &cmd, reason, ack);
		return;
	}

	/* Step 3: target. A command for another node never acts on this one. */
	if (cmd.target_uid != p->own_uid) {
		p->n_rejected++;
		build_ack(p, &cmd, AB_REASON_WRONG_TARGET, ack);
		return;
	}

	/* Step 4: replay window against the persisted counters. */
	switch (ab_cmd_replay_check(p->last_seq, p->last_cmd_id, &cmd)) {
	case AB_REPLAY_NEW:
		break;
	case AB_REPLAY_DUPLICATE:
		/* Retransmit of a command we already handled: never re-apply, re-send its ack. */
		if (p->have_last_ack) {
			*ack = p->last_ack;
		} else {
			/* After a reboot the ack is gone; report "applied" with today's state. */
			build_ack(p, &cmd, AB_OK, ack);
		}
		return;
	case AB_REPLAY_STALE:
	default:
		p->n_rejected++;
		build_ack(p, &cmd, AB_REASON_REPLAY, ack);
		return;
	}

	/* Steps 5-6: capabilities and mode. */
	reason = check_against_node(p, &cmd);
	if (reason != AB_OK) {
		p->n_rejected++;
		build_ack(p, &cmd, reason, ack);
		return;
	}

	/*
	 * Step 7: persist BEFORE applying. The record holds the new counters and the config as
	 * it will be after this command, so flash and RAM can never disagree after a reset.
	 */
	rec.last_seq = cmd.seq;
	memcpy(rec.last_cmd_id, cmd.cmd_id, sizeof(rec.last_cmd_id));
	rec.cfg = p->ctrl->cfg;
	if (cmd.type == AB_CMD_SET_RULE) {
		rec.cfg.rules[cmd.p.set_rule.output] = cmd.p.set_rule;
		rec.cfg.rule_mask = (uint8_t)(rec.cfg.rule_mask | (1u << cmd.p.set_rule.output));
	} else if (cmd.type == AB_CMD_SET_REPORT_INTERVAL) {
		rec.cfg.report_interval_s = cmd.p.set_report_interval.interval_s;
	}
	if (p->persist == NULL || p->persist(&rec, p->persist_user) != 0) {
		/* Not durable -> not applied, counters unchanged (the cloud may retry). */
		p->n_rejected++;
		build_ack(p, &cmd, AB_REASON_INTERNAL, ack);
		return;
	}
	p->last_seq = cmd.seq;
	memcpy(p->last_cmd_id, cmd.cmd_id, sizeof(p->last_cmd_id));

	/* Step 8: apply. Step 9: ack with the resulting reported state. */
	apply(p, &cmd, fx);
	build_ack(p, &cmd, AB_OK, ack);
	p->last_ack = *ack;
	p->have_last_ack = true;
}
