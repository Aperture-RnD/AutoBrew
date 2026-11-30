/**
 * Reference implementation of the alert-rule semantics (ADR-0007), shared by every layer
 * that needs to predict or reproduce what a node does: the device simulator, UI previews,
 * and tests. The node firmware implements the identical logic in C as `ab_rule_eval()` in
 * firmware/protocol/autobrew_protocol.h; `test/rules.test.ts` and the host C tests run the
 * same vectors, so the two cannot drift.
 *
 * All comparisons are done on int32 ten-thousandths (the on-air representation), exactly as
 * the firmware does, so floating-point rounding can never make TS and C disagree.
 */
import { ON_AIR_VALUE_SCALE } from '../catalog.js';
import type { Capabilities, Channel, Mode, Output, OutputState, Rule } from './model.js';

/** Converts a canonical-unit number to int32 ten-thousandths (inputs are already validated). */
const e4 = (v: number): number => Math.round(v * ON_AIR_VALUE_SCALE);

/** The subset of a channel reading a rule looks at. */
export type RuleInput = Pick<Channel, 'status' | 'value'> | undefined;

/**
 * Evaluates one alert rule for one reading and returns the indicator's next state.
 *
 * @param rule    the (validated) rule
 * @param channel the reading of `rule.ch`, or `undefined` if the node has no such reading
 * @param current the indicator's current state (needed for hysteresis)
 */
export function evaluateRule(rule: Rule, channel: RuleInput, current: OutputState): OutputState {
  // Disabled rules leave the indicator off (auto mode only; manual never calls this).
  if (!rule.enabled) return 'off';
  // Fail-loud: no trustworthy reading => alert, never a silent "everything is fine".
  if (channel?.status !== 'ok' || channel.value === null) return 'on';

  const v = e4(channel.value);
  const h = e4(rule.hysteresis);
  const lo = rule.low === null ? null : e4(rule.low);
  const hi = rule.high === null ? null : e4(rule.high);

  // Trigger condition: the reading has left the band on the watched side(s).
  const tooHigh = rule.trigger !== 'below' && hi !== null && v > hi;
  const tooLow = rule.trigger !== 'above' && lo !== null && v < lo;
  if (tooHigh || tooLow) return 'on';

  // Clear condition: back inside the band by at least the hysteresis on every watched side.
  const clearHigh = rule.trigger === 'below' || (hi !== null && v <= hi - h);
  const clearLow = rule.trigger === 'above' || (lo !== null && v >= lo + h);
  if (clearHigh && clearLow) return 'off';

  // Inside the hysteresis margin: hold the current state (prevents flicker).
  return current;
}

/**
 * Computes the node's indicator states after one sampling cycle, exactly as the firmware
 * does: in `auto` every output is driven by its rule (or `off` without one); in `manual`
 * outputs keep their commanded states. Output kinds and order come from `caps`.
 */
export function computeOutputs(
  mode: Mode,
  caps: Capabilities,
  rules: readonly Rule[],
  channels: readonly Channel[],
  current: readonly Output[],
): Output[] {
  return caps.outputs.map((cap) => {
    const prev = current.find((o) => o.id === cap.id);
    if (mode === 'manual') return prev ?? { id: cap.id, kind: cap.kind, state: 'off' };
    const rule = rules.find((r) => r.output === cap.id);
    const state = rule
      ? evaluateRule(rule, channels.find((c) => c.ch === rule.ch), prev?.state ?? 'off')
      : 'off';
    // Auto mode drives indicators at full level; a manual level does not carry over.
    return { id: cap.id, kind: cap.kind, state };
  });
}
