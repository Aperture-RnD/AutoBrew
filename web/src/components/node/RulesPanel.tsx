/**
 * Automatic alert rules ("automatic control settings"): one generic rule per indicator -
 * channel + trigger (above / below / outside) + low/high thresholds + hysteresis
 * (shared/src/device/model.ts, ADR-0007). The rules listed are the ones the NODE reports;
 * editing sends a `setRule` command and the list changes only once the node confirms.
 * Disabled rules are flagged prominently (they can silently suppress alerts).
 */
import { useId, useState } from "react";
import type { SyntheticEvent } from "react";
import {
  CHANNEL_KINDS,
  RULE_HYSTERESIS_MAX,
  RULE_HYSTERESIS_MIN,
  Rule as RuleSchema,
  type Capabilities,
  type CommandParams,
  type Rule,
  type RuleTrigger,
} from "@autobrew/shared";
import type { NodeSettingsDto } from "../../api/endpoints";
import { isBusy, type CommandRun } from "../../commands/useCommandRunner";
import {
  deltaFromDisplay,
  deltaToDisplay,
  displayUnit,
  formatReading,
  fromDisplay,
  toDisplay,
} from "../../domain/format";
import { channelName, describeRule, outputName } from "../../domain/nodeView";
import { useTemperatureUnit, type TemperatureUnit } from "../../lib/prefs";

interface Props {
  caps: Capabilities | null;
  rules: readonly Rule[] | null;
  settings: NodeSettingsDto;
  run: CommandRun;
  send: (cmd: CommandParams) => void;
}

export function RulesPanel({ caps, rules, settings, run, send }: Props) {
  const unit = useTemperatureUnit();
  const [editing, setEditing] = useState<number | null>(null);

  if (!caps || rules === null) {
    return (
      <section className="card" aria-labelledby="rules-title">
        <h2 id="rules-title">Alert rules</h2>
        <p className="muted">This node hasn't reported its configuration yet.</p>
      </section>
    );
  }

  return (
    <section className="card stack" aria-labelledby="rules-title">
      <div>
        <h2 id="rules-title">Alert rules</h2>
        <p className="muted small">
          In automatic mode each indicator follows its rule. The node evaluates rules itself, so
          alerts keep working even if the internet connection drops. If a sensor stops responding,
          its indicator turns on.
        </p>
      </div>
      {caps.outputs.length === 0 ? <p className="muted">This node has no indicators.</p> : null}
      <ul className="output-controls">
        {caps.outputs.map((o) => {
          const rule = rules.find((r) => r.output === o.id) ?? null;
          const ch = rule ? caps.channels.find((c) => c.ch === rule.ch) : undefined;
          const name = outputName(settings, o.id, o.kind);
          return (
            <li key={o.id} className="stack">
              <div className="row">
                <strong>{name}</strong>
                {rule && ch ? (
                  <>
                    {!rule.enabled ? <span className="badge badge--stale">Disabled</span> : null}
                    <span>
                      {channelName(settings, ch.ch, ch.kind, caps.channels)}:{" "}
                      {describeRule(rule, (v) => formatReading(ch.kind, v, unit))}
                    </span>
                  </>
                ) : (
                  <span className="muted">No rule: stays off in automatic mode.</span>
                )}
                {editing !== o.id ? (
                  <button
                    type="button"
                    className="button button--secondary button--small"
                    disabled={isBusy(run)}
                    onClick={() => {
                      setEditing(o.id);
                    }}
                  >
                    {rule ? "Edit rule" : "Add rule"}
                    <span className="visually-hidden"> for {name}</span>
                  </button>
                ) : null}
              </div>
              {editing === o.id ? (
                <RuleForm
                  output={o.id}
                  outputLabel={name}
                  caps={caps}
                  rule={rule}
                  settings={settings}
                  busy={isBusy(run)}
                  tempUnit={unit}
                  onCancel={() => {
                    setEditing(null);
                  }}
                  onSubmit={(r) => {
                    send({ type: "setRule", rule: r });
                    setEditing(null);
                  }}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Rounds to the on-air resolution (0.0001). */
const r4 = (v: number) => Math.round(v * 10_000) / 10_000;

/** Edit form for one rule; values are entered in display units and converted back. */
function RuleForm(props: {
  output: number;
  outputLabel: string;
  caps: Capabilities;
  rule: Rule | null;
  settings: NodeSettingsDto;
  busy: boolean;
  tempUnit: TemperatureUnit;
  onCancel: () => void;
  onSubmit: (rule: Rule) => void;
}) {
  const { caps, rule, settings, tempUnit } = props;
  const id = useId();
  const [ch, setCh] = useState<number>(rule?.ch ?? caps.channels[0]?.ch ?? 0);
  const kind = caps.channels.find((c) => c.ch === ch)?.kind ?? "generic";
  const show = (v: number | null) =>
    v === null ? "" : String(r4(toDisplay(kind, v, tempUnit).value));
  const [trigger, setTrigger] = useState<RuleTrigger>(rule?.trigger ?? "outside");
  const [low, setLow] = useState(() => show(rule?.low ?? null));
  const [high, setHigh] = useState(() => show(rule?.high ?? null));
  const [hyst, setHyst] = useState(() =>
    rule ? String(r4(deltaToDisplay(kind, rule.hysteresis, tempUnit))) : "0.5",
  );
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [errors, setErrors] = useState<{
    low?: string;
    high?: string;
    hyst?: string;
    form?: string;
  }>({});
  const u = displayUnit(kind, tempUnit);
  const spec = CHANNEL_KINDS[kind];
  const needLow = trigger !== "above";
  const needHigh = trigger !== "below";

  /** Validates (catalog range, then the shared Rule schema) and submits. */
  function onSubmit(e: SyntheticEvent) {
    e.preventDefault();
    const errs: typeof errors = {};
    const parse = (text: string, field: "low" | "high"): number | null => {
      const n = Number(text);
      const canon = fromDisplay(kind, n, tempUnit);
      if (text.trim() === "" || !Number.isFinite(n) || canon < spec.min || canon > spec.max) {
        errs[field] =
          `Enter a number between ${formatReading(kind, spec.min, tempUnit)} and ${formatReading(kind, spec.max, tempUnit)}.`;
        return null;
      }
      return r4(canon);
    };
    const lo = needLow ? parse(low, "low") : null;
    const hi = needHigh ? parse(high, "high") : null;
    const hy = r4(deltaFromDisplay(kind, Number(hyst), tempUnit));
    if (!Number.isFinite(hy) || hy < RULE_HYSTERESIS_MIN || hy > RULE_HYSTERESIS_MAX) {
      errs.hyst = "Enter a positive margin (at least 0.0001).";
    }
    if (Object.keys(errs).length === 0) {
      const candidate = {
        output: props.output,
        ch,
        trigger,
        low: lo,
        high: hi,
        hysteresis: hy,
        enabled,
      };
      const checked = RuleSchema.safeParse(candidate);
      if (!checked.success) {
        errs.form =
          trigger === "outside"
            ? "The high limit must be above the low limit by more than twice the margin."
            : "Those values don't form a valid rule.";
      } else {
        setErrors({});
        props.onSubmit(checked.data);
        return;
      }
    }
    setErrors(errs);
  }

  const numberField = (
    field: "low" | "high" | "hyst",
    label: string,
    hint: string,
    value: string,
    set: (v: string) => void,
  ) => (
    <div className="field">
      <label htmlFor={`${id}-${field}`}>{label}</label>
      <span className="hint" id={`${id}-${field}-hint`}>
        {hint}
      </span>
      <input
        id={`${id}-${field}`}
        type="number"
        inputMode="decimal"
        step="any"
        value={value}
        aria-invalid={errors[field] ? true : undefined}
        aria-describedby={`${id}-${field}-hint${errors[field] ? ` ${id}-${field}-err` : ""}`}
        onChange={(e) => {
          set(e.target.value);
        }}
      />
      {errors[field] ? (
        <span className="field-error" id={`${id}-${field}-err`}>
          {errors[field]}
        </span>
      ) : null}
    </div>
  );

  return (
    <form
      className="form"
      onSubmit={onSubmit}
      noValidate
      aria-label={`Alert rule for ${props.outputLabel}`}
    >
      <div className="field">
        <label htmlFor={`${id}-ch`}>Reading to watch</label>
        <select
          id={`${id}-ch`}
          value={ch}
          onChange={(e) => {
            setCh(Number(e.target.value));
          }}
        >
          {caps.channels.map((c) => (
            <option key={c.ch} value={c.ch}>
              {channelName(settings, c.ch, c.kind, caps.channels)}
            </option>
          ))}
        </select>
      </div>
      <fieldset>
        <legend>Turn the indicator on when the reading is</legend>
        <div className="radio-row">
          {(
            [
              ["above", "Too high"],
              ["below", "Too low"],
              ["outside", "Outside a range"],
            ] as const
          ).map(([value, text]) => (
            <label key={value}>
              <input
                type="radio"
                name={`${id}-trigger`}
                checked={trigger === value}
                onChange={() => {
                  setTrigger(value);
                }}
              />
              {text}
            </label>
          ))}
        </div>
      </fieldset>
      {needLow
        ? numberField(
            "low",
            `Low limit (${u || "value"})`,
            "Alert when the reading goes below this.",
            low,
            setLow,
          )
        : null}
      {needHigh
        ? numberField(
            "high",
            `High limit (${u || "value"})`,
            "Alert when the reading goes above this.",
            high,
            setHigh,
          )
        : null}
      {numberField(
        "hyst",
        `Margin (${u || "value"})`,
        "How far back inside the limit the reading must come before the indicator turns off (avoids flicker).",
        hyst,
        setHyst,
      )}
      <label className="row">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            setEnabled(e.target.checked);
          }}
        />
        Rule enabled
      </label>
      {!enabled ? (
        <p className="callout callout--warning small">
          A disabled rule never signals, even if the reading is out of range.
        </p>
      ) : null}
      {errors.form ? (
        <p className="field-error" role="alert">
          {errors.form}
        </p>
      ) : null}
      <div className="row">
        <button type="submit" className="button" disabled={props.busy}>
          Send to node
        </button>
        <button type="button" className="button button--secondary" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
