/**
 * Generic, catalog-driven presentation of a node: channel and output names, rule wording,
 * and alerts. Nothing here knows which sensors or indicators a particular node has; it
 * renders whatever the node reports (ADR-0004).
 *
 * Monitor-only (ADR-0007): outputs are INDICATORS (LEDs, buzzers, displays). Copy describes
 * them as signalling the brewer, never as heating, cooling or otherwise acting on the brew.
 */
import {
  CHANNEL_KINDS,
  OUTPUT_KINDS,
  type Channel,
  type ChannelKind,
  type Fault,
  type Mode,
  type OutputKind,
  type Rule,
} from "@autobrew/shared";
import type { NodeSettingsDto } from "../api/endpoints";

/** The minimum a channel needs to be named: its index and kind. */
export interface ChannelRef {
  readonly ch: number;
  readonly kind: ChannelKind;
}

/**
 * Default name for a channel when the owner hasn't labelled it: the catalog label, plus a
 * number when the node reports more than one channel of the same kind ("Temperature 1",
 * "Temperature 2"), so two probes never show up as two identical tiles. The number is the
 * channel's position among channels of that kind, ordered by channel index, so it stays the
 * same on every page.
 */
export function defaultChannelName(ch: number, kind: ChannelKind, all: readonly ChannelRef[]) {
  const sameKind = all
    .filter((c) => c.kind === kind)
    .map((c) => c.ch)
    .sort((a, b) => a - b);
  const base = CHANNEL_KINDS[kind].label;
  if (sameKind.length < 2) return base;
  const pos = sameKind.indexOf(ch);
  // A channel missing from `all` falls back to its 1-based index so it still differs.
  return `${base} ${String(pos >= 0 ? pos + 1 : ch + 1)}`;
}

/**
 * Human name for a channel: the owner's label, else the default name. `all` is every
 * channel the node reports; it is what lets the default tell same-kind channels apart.
 */
export function channelName(
  settings: Pick<NodeSettingsDto, "channelLabels"> | null,
  ch: number,
  kind: ChannelKind,
  all: readonly ChannelRef[],
): string {
  const custom = settings?.channelLabels.find((l) => l.ch === ch)?.label;
  return custom ?? defaultChannelName(ch, kind, all);
}

/** Example label shown as a hint in the settings form, chosen to fit the channel's kind. */
const LABEL_EXAMPLES: Partial<Record<ChannelKind, readonly string[]>> = {
  temperature: ["Wort temperature", "Room temperature", "Cooler temperature"],
  humidity: ["Room humidity"],
  pressure: ["Room air pressure"],
  vessel_pressure: ["Keg pressure"],
  specific_gravity: ["Wort gravity"],
  co2: ["Room CO2"],
  airlock_activity: ["Airlock bubbles"],
  ph: ["Mash pH"],
  light: ["Room light"],
  voltage: ["Battery"],
};

/** Hint example for a channel's label input, different for each same-kind channel. */
export function labelExample(ch: number, kind: ChannelKind, all: readonly ChannelRef[]): string {
  const examples = LABEL_EXAMPLES[kind];
  if (!examples || examples.length === 0)
    return `Fermenter 1 ${CHANNEL_KINDS[kind].label.toLowerCase()}`;
  const pos = Math.max(
    0,
    all
      .filter((c) => c.kind === kind)
      .map((c) => c.ch)
      .sort((a, b) => a - b)
      .indexOf(ch),
  );
  return examples[pos % examples.length] ?? CHANNEL_KINDS[kind].label;
}

/** Human name for an output: the owner's label, else `<catalog label> <n>`. */
export function outputName(
  settings: Pick<NodeSettingsDto, "outputLabels"> | null,
  id: number,
  kind: OutputKind,
): string {
  const custom = settings?.outputLabels.find((l) => l.id === id)?.label;
  return custom ?? `${OUTPUT_KINDS[kind].label} ${id + 1}`;
}

/**
 * Plain-language description of a rule (ADR-0007 semantics, shared `evaluateRule`): the
 * indicator turns on when the reading leaves the band on the watched side(s), and turns off
 * once it is back inside by at least the hysteresis. `fmt` formats a canonical value.
 */
export function describeRule(rule: Rule, fmt: (v: number) => string): string {
  const band =
    rule.trigger === "above"
      ? `rises above ${fmt(rule.high ?? 0)}`
      : rule.trigger === "below"
        ? `falls below ${fmt(rule.low ?? 0)}`
        : `leaves the range ${fmt(rule.low ?? 0)} to ${fmt(rule.high ?? 0)}`;
  return `On when the reading ${band}; off again once it is ${fmt(rule.hysteresis)} back inside.`;
}

/** True when a reading is past the rule's trigger threshold(s). */
export function isRuleBreached(rule: Rule, value: number): boolean {
  const tooHigh = rule.trigger !== "below" && rule.high !== null && value > rule.high;
  const tooLow = rule.trigger !== "above" && rule.low !== null && value < rule.low;
  return tooHigh || tooLow;
}

/** Wording for each device fault flag. */
export const FAULT_TEXT: Record<Fault, string> = {
  sensor_fault: "A sensor isn't responding. Its readings are missing until it reconnects.",
  sensor_out_of_range: "A sensor reported an impossible value, so that reading was discarded.",
  output_fault: "An indicator reported a hardware error (for example an LED or buzzer fault).",
  link_loss_fallback: "The node lost contact with the gateway and returned to automatic mode.",
  low_battery: "The node's battery is low.",
  watchdog_reset: "The node restarted itself after a software fault.",
  config_invalid: "The node's saved settings were invalid, so it loaded safe defaults.",
};

export type AlertSeverity = "critical" | "warning" | "info";

export interface NodeAlert {
  readonly id: string;
  readonly severity: AlertSeverity;
  readonly message: string;
}

/**
 * Drops channels the owner hid in Names and labels (no sensor fitted there on this node), so
 * they show no reading, chart or "No reading" alert. The node still reports them.
 */
export function visibleChannels<T extends { ch: number }>(
  channels: readonly T[],
  hidden: readonly number[] | undefined,
): T[] {
  const h = new Set(hidden ?? []);
  return channels.filter((c) => !h.has(c.ch));
}

/**
 * Alerts derived from device-reported data: faulted channels, readings outside the
 * brewer's alert band (when rules are known), device fault flags, and, because they can
 * silently suppress alerts (threat model: alert suppression), manual mode and disabled
 * rules.
 */
export function deriveAlerts(input: {
  channels: readonly Channel[] | null;
  faults: readonly Fault[] | null;
  rules: readonly Rule[] | null;
  mode: Mode | null;
  settings: Pick<NodeSettingsDto, "channelLabels"> | null;
  format: (kind: ChannelKind, value: number) => string;
  /** Channels hidden by the owner: no alerts for them, nor for rules on them. */
  hiddenChannels?: readonly number[];
}): NodeAlert[] {
  const alerts: NodeAlert[] = [];
  const hidden = new Set(input.hiddenChannels ?? []);
  const anyChannelFault = (input.channels ?? []).some((c) => c.status === "fault");
  for (const c of visibleChannels(input.channels ?? [], input.hiddenChannels)) {
    if (c.status === "fault") {
      alerts.push({
        id: `ch-${c.ch}-fault`,
        severity: "critical",
        message: `No reading from ${channelName(input.settings, c.ch, c.kind, input.channels ?? [])}: the sensor isn't responding.`,
      });
    }
  }
  for (const rule of input.rules ?? []) {
    if (!rule.enabled || hidden.has(rule.ch)) continue;
    const c = input.channels?.find((x) => x.ch === rule.ch);
    if (c?.status !== "ok" || c.value === null || !isRuleBreached(rule, c.value)) continue;
    const high = rule.high !== null && c.value > rule.high;
    const limit = (high ? rule.high : rule.low) ?? 0;
    alerts.push({
      id: `rule-${rule.output}`,
      severity: "warning",
      message: `${channelName(input.settings, c.ch, c.kind, input.channels ?? [])} is ${high ? "above" : "below"} your alert range: ${input.format(c.kind, c.value)} (limit ${input.format(c.kind, limit)}).`,
    });
  }
  if (input.mode === "manual") {
    alerts.push({
      id: "mode-manual",
      severity: "warning",
      message:
        "Manual mode: indicators are NOT following your alert rules. Switch back to automatic to get alerts.",
    });
  }
  // A rule switched off because its sensor isn't fitted (hidden channel) is expected.
  const disabled = (input.rules ?? []).filter((r) => !r.enabled && !hidden.has(r.ch)).length;
  if (disabled > 0) {
    alerts.push({
      id: "rules-disabled",
      severity: "warning",
      message: `${disabled} alert rule${disabled === 1 ? " is" : "s are"} disabled, so ${disabled === 1 ? "its indicator" : "their indicators"} won't signal problems.`,
    });
  }
  for (const f of input.faults ?? []) {
    // A channel fault is already reported per channel above, or belongs to a hidden channel
    // (no sensor fitted), so the node's general sensor_fault flag adds nothing.
    if (f === "sensor_fault" && anyChannelFault) continue;
    alerts.push({
      id: `fault-${f}`,
      severity: f === "low_battery" || f === "watchdog_reset" ? "info" : "warning",
      message: FAULT_TEXT[f],
    });
  }
  return alerts;
}
