/**
 * Device data model building blocks: channels, indicator outputs, alert rules,
 * capabilities, modes and faults. These appear inside MQTT messages *and* API DTOs, so the
 * cloud, the web UI and the firmware C structs all describe a node the same way.
 *
 * Monitor-only (ADR-0007): outputs are indicators. "Automatic control" means the node's
 * local rules switch indicators on when a reading leaves its band; nothing acts on the brew.
 */
import { z } from 'zod';
import {
  CHANNEL_KINDS,
  ChannelKindSchema,
  OUTPUT_KINDS,
  ON_AIR_VALUE_SCALE,
  OutputKindSchema,
  UnitSchema,
  VALUE_ABS_MAX,
  inKindRange,
  isOnAirValue,
} from '../catalog.js';

/** Max channels per node. Mirrors `AB_MAX_CHANNELS` (BLE frame sizing depends on it). */
export const MAX_CHANNELS = 8;
/** Max indicator outputs per node. Mirrors `AB_MAX_OUTPUTS`. */
export const MAX_OUTPUTS = 4;
/** Max alert rules per node: at most one rule drives each indicator. */
export const MAX_RULES = MAX_OUTPUTS;
/** Max simultaneously reported faults (bounded by the on-air u16 bitmask). */
export const MAX_FAULTS = 16;

/** Channel index on a node (0-based, stable across reboots for a given firmware). */
export const ChannelIndex = z.int().min(0).max(MAX_CHANNELS - 1);
/** Output index on a node (0-based). */
export const OutputIndex = z.int().min(0).max(MAX_OUTPUTS - 1);

/**
 * A measured value or rule threshold in the kind's canonical unit: bounded so that it fits
 * the on-air int32 ten-thousandths encoding, with at most 4 decimal places (0.0001
 * resolution, ADR-0002 rev. 2).
 */
export const OnAirNumber = z
  .number()
  .min(-VALUE_ABS_MAX)
  .max(VALUE_ABS_MAX)
  .refine(isOnAirValue, 'must have at most 4 decimal places (0.0001 resolution)');

/**
 * Operating mode.
 *  - `auto`: the node's local alert rules drive its indicators from sensor readings.
 *  - `manual`: indicators hold the state last commanded by `setOutput` (manual override,
 *    e.g. to silence a buzzer or test an LED).
 * On link loss the node reverts from `manual` to `auto` (so alerts can't stay silenced
 * while nobody can see the dashboard). Codes mirror `AB_MODE_*`.
 */
export const MODES = { auto: 0, manual: 1 } as const;
export const Mode = z.enum(['auto', 'manual']);
export type Mode = z.infer<typeof Mode>;

/**
 * Fault flags a node can raise. On air they are bits of a u16 (`AB_FAULT_*`, bit = value).
 * Append-only; bit 2 (`interlock_tripped`) was retired by ADR-0007 and must not be reused.
 */
export const FAULTS = {
  sensor_fault: 0, // a sensor failed to read (bus error, timeout, CRC, disconnected)
  sensor_out_of_range: 1, // a reading fell outside the catalog's plausible range
  output_fault: 3, // an indicator driver reported an error (LED open, buzzer stuck)
  link_loss_fallback: 4, // node reverted from manual to auto after losing the gateway
  low_battery: 5,
  watchdog_reset: 6, // last boot was caused by the watchdog
  config_invalid: 7, // stored rules failed validation at boot; defaults loaded
} as const;
/** Fault bits retired by ADR-0007 (never reuse). */
export const RETIRED_FAULT_BITS = [2] as const;
export type Fault = keyof typeof FAULTS;
export const FAULT_NAMES = Object.keys(FAULTS) as [Fault, ...Fault[]];
export const FaultSchema = z.enum(FAULT_NAMES);

/** List of active faults: unique, bounded. */
export const FaultList = z
  .array(FaultSchema)
  .max(MAX_FAULTS)
  .refine((a) => new Set(a).size === a.length, 'faults must be unique');

/** Channel reading status. A faulted channel carries `value: null`. */
export const ChannelStatus = z.enum(['ok', 'fault']);

/**
 * One sensor channel reading: `{ch, kind, unit, value, status}`.
 * Invariants (checked below): `unit` is the kind's canonical unit; an `ok` value is
 * within the kind's plausible range and has <= 4 decimals; a `fault` carries `value: null`.
 */
export const Channel = z
  .strictObject({
    ch: ChannelIndex,
    kind: ChannelKindSchema,
    unit: UnitSchema,
    value: OnAirNumber.nullable(),
    status: ChannelStatus,
  })
  .superRefine((c, ctx) => {
    const spec = CHANNEL_KINDS[c.kind];
    if (c.unit !== spec.unit) {
      ctx.addIssue({ code: 'custom', path: ['unit'], message: `unit for ${c.kind} must be ${spec.unit}` });
    }
    if (c.status === 'ok') {
      if (c.value === null) {
        ctx.addIssue({ code: 'custom', path: ['value'], message: 'ok channel requires a value' });
      } else if (!inKindRange(c.kind, c.value)) {
        ctx.addIssue({
          code: 'custom',
          path: ['value'],
          message: `value out of range for ${c.kind} [${String(spec.min)}, ${String(spec.max)}]`,
        });
      }
    } else if (c.value !== null) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'faulted channel must have value null' });
    }
  });
export type Channel = z.infer<typeof Channel>;

/** Output state. Codes mirror `AB_OUTPUT_STATE_*`. */
export const OutputState = z.enum(['off', 'on']);
export type OutputState = z.infer<typeof OutputState>;

/** Brightness / volume level in percent for outputs whose kind `supportsLevel`. */
export const OutputLevel = z.int().min(1).max(100);

/**
 * One indicator output as reported by the device: `{id, kind, state, level?}`.
 * `level` is only meaningful for kinds that support it and only while `on`.
 */
export const Output = z
  .strictObject({
    id: OutputIndex,
    kind: OutputKindSchema,
    state: OutputState,
    level: OutputLevel.optional(),
  })
  .superRefine((o, ctx) => {
    if (o.level !== undefined) {
      if (!OUTPUT_KINDS[o.kind].supportsLevel) {
        ctx.addIssue({ code: 'custom', path: ['level'], message: `${o.kind} does not support a level` });
      }
      if (o.state === 'off') {
        ctx.addIssue({ code: 'custom', path: ['level'], message: 'level only allowed while on' });
      }
    }
  });
export type Output = z.infer<typeof Output>;

/**
 * When an alert rule fires. Codes mirror `AB_TRIGGER_*`.
 *  - `above`:   reading > `high`            (e.g. ale too warm)
 *  - `below`:   reading < `low`             (e.g. lager too cold, airlock stopped)
 *  - `outside`: reading < `low` OR > `high` (style temperature band)
 */
export const RuleTrigger = z.enum(['above', 'below', 'outside']);
export type RuleTrigger = z.infer<typeof RuleTrigger>;
/** On-air trigger codes (`AB_TRIGGER_*`). */
export const RULE_TRIGGERS = { above: 0, below: 1, outside: 2 } as const;

/** Hysteresis bounds (canonical units). On air: 1 .. 10 000 000 ten-thousandths. */
export const RULE_HYSTERESIS_MIN = 0.0001;
export const RULE_HYSTERESIS_MAX = 1000;

/**
 * Generic alert rule (ADR-0007): drive one indicator when one channel is outside a band.
 * Keeps the 2B shape "channel + threshold(s) + hysteresis -> output", minus the
 * actuator-only fields (direction raise/lower, min on/off dwell times).
 *
 * Semantics — implemented by `evaluateRule` (shared/src/device/rules.ts) and
 * `ab_rule_eval` (autobrew_protocol.h); both MUST agree (tests use the same vectors):
 *  - The rule is ACTIVE (indicator `on`) when the trigger condition holds:
 *      above: v > high      below: v < low      outside: v < low || v > high
 *  - It CLEARS (indicator `off`) only once the reading is back inside the band by at
 *    least `hysteresis`:
 *      above: v <= high - h   below: v >= low + h   outside: low + h <= v <= high - h
 *  - In between, the indicator keeps its current state (that's the hysteresis: no flicker
 *    when a reading hovers at a threshold).
 *  - FAIL-LOUD: if the rule's channel is faulted or missing, the indicator turns `on`
 *    (an absent alert must never be mistaken for "all fine").
 *  - A disabled rule leaves its indicator `off` in auto mode.
 *  - Only applies in `auto` mode; in `manual` the commanded state holds.
 * Unused thresholds are `null` (`above` has no `low`, `below` has no `high`).
 * Thresholds are in the channel kind's canonical unit at 0.0001 resolution; the cloud
 * additionally checks them against the channel's catalog range (`checkRuleAgainstCaps`).
 */
export const Rule = z
  .strictObject({
    output: OutputIndex,
    ch: ChannelIndex,
    trigger: RuleTrigger,
    low: OnAirNumber.nullable(),
    high: OnAirNumber.nullable(),
    hysteresis: z
      .number()
      .min(RULE_HYSTERESIS_MIN)
      .max(RULE_HYSTERESIS_MAX)
      .refine(isOnAirValue, 'must have at most 4 decimal places (0.0001 resolution)'),
    enabled: z.boolean(),
  })
  .superRefine((r, ctx) => {
    const needLow = r.trigger !== 'above';
    const needHigh = r.trigger !== 'below';
    if (needLow !== (r.low !== null)) {
      ctx.addIssue({ code: 'custom', path: ['low'], message: needLow ? `${r.trigger} requires low` : 'above must have low null' });
    }
    if (needHigh !== (r.high !== null)) {
      ctx.addIssue({ code: 'custom', path: ['high'], message: needHigh ? `${r.trigger} requires high` : 'below must have high null' });
    }
    // The clear band [low + h, high - h] must be non-empty, or the alert could never clear.
    // Compared in integer ten-thousandths, exactly like ab_rule_valid() in C.
    const e4 = (v: number): number => Math.round(v * ON_AIR_VALUE_SCALE);
    if (r.trigger === 'outside' && r.low !== null && r.high !== null && e4(r.high) - e4(r.low) <= 2 * e4(r.hysteresis)) {
      ctx.addIssue({ code: 'custom', path: ['high'], message: 'high - low must exceed 2 * hysteresis' });
    }
  });
export type Rule = z.infer<typeof Rule>;

/** Rules list: at most one rule per output. */
export const RuleList = z
  .array(Rule)
  .max(MAX_RULES)
  .refine((rs) => new Set(rs.map((r) => r.output)).size === rs.length, 'at most one rule per output');

/** Channel capability advertised by a node. */
export const ChannelCap = z
  .strictObject({
    ch: ChannelIndex,
    kind: ChannelKindSchema,
    unit: UnitSchema,
  })
  .refine((c) => c.unit === CHANNEL_KINDS[c.kind].unit, { path: ['unit'], message: 'unit must match kind' });
export type ChannelCap = z.infer<typeof ChannelCap>;

/** Indicator output capability advertised by a node. */
export const OutputCap = z.strictObject({
  id: OutputIndex,
  kind: OutputKindSchema,
});
export type OutputCap = z.infer<typeof OutputCap>;

/**
 * What a node can measure and which indicators it has. The UI renders exactly these, so
 * adding a sensor never requires a UI or backend change (ADR-0004).
 */
export const Capabilities = z
  .strictObject({
    channels: z.array(ChannelCap).min(1).max(MAX_CHANNELS),
    outputs: z.array(OutputCap).max(MAX_OUTPUTS),
  })
  .superRefine((c, ctx) => {
    if (new Set(c.channels.map((x) => x.ch)).size !== c.channels.length) {
      ctx.addIssue({ code: 'custom', path: ['channels'], message: 'duplicate channel index' });
    }
    if (new Set(c.outputs.map((x) => x.id)).size !== c.outputs.length) {
      ctx.addIssue({ code: 'custom', path: ['outputs'], message: 'duplicate output id' });
    }
  });
export type Capabilities = z.infer<typeof Capabilities>;

/** Channels array with unique indices (used by telemetry and history). */
export const ChannelList = z
  .array(Channel)
  .min(1)
  .max(MAX_CHANNELS)
  .refine((a) => new Set(a.map((c) => c.ch)).size === a.length, 'duplicate channel index');

/** Outputs array with unique ids. */
export const OutputList = z
  .array(Output)
  .max(MAX_OUTPUTS)
  .refine((a) => new Set(a.map((o) => o.id)).size === a.length, 'duplicate output id');

/** Firmware version (SemVer 2.0, bounded). */
export const FirmwareVersion = z
  .string()
  .max(32)
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]{1,16})?$/, 'invalid semver');

/** Telemetry reporting interval bounds (seconds). */
export const REPORT_INTERVAL_MIN_S = 5;
export const REPORT_INTERVAL_MAX_S = 3600;
export const ReportIntervalS = z.int().min(REPORT_INTERVAL_MIN_S).max(REPORT_INTERVAL_MAX_S);

/**
 * The device-reported indicator state: what the node says it is *actually* doing.
 * Command acks carry this so the UI never has to assume a command worked (CLAUDE.md §1.3).
 */
export const ReportedControlState = z.strictObject({
  mode: Mode,
  outputs: OutputList,
  rules: RuleList,
  faults: FaultList,
});
export type ReportedControlState = z.infer<typeof ReportedControlState>;

/** Problems found when checking a rule or output reference against a node's capabilities. */
export interface CapabilityIssue {
  path: (string | number)[];
  message: string;
}

/**
 * Checks that a rule references an existing channel/output and that its thresholds lie
 * within the referenced channel kind's plausible range. Used by the API before a `setRule`
 * command is published, and by the node (in C) before applying it.
 */
export function checkRuleAgainstCaps(rule: Rule, caps: Capabilities): CapabilityIssue[] {
  const issues: CapabilityIssue[] = [];
  const ch = caps.channels.find((c) => c.ch === rule.ch);
  if (!ch) issues.push({ path: ['ch'], message: `node has no channel ${String(rule.ch)}` });
  if (!caps.outputs.some((o) => o.id === rule.output)) {
    issues.push({ path: ['output'], message: `node has no output ${String(rule.output)}` });
  }
  if (ch) {
    for (const key of ['low', 'high'] as const) {
      const v = rule[key];
      if (v !== null && !inKindRange(ch.kind, v)) {
        issues.push({ path: [key], message: `${key} out of range for ${ch.kind}` });
      }
    }
  }
  return issues;
}
