/**
 * Latest channel readings and indicator outputs, rendered generically from whatever the node
 * reports (catalog-driven). Honesty rules:
 *  - a faulted channel shows "No reading" and NEVER a previous value;
 *  - when the node is stale/offline the values are labelled as last-known, with their time.
 */
import type { Channel, Output } from "@autobrew/shared";
import type { NodeSettingsDto } from "../../api/endpoints";
import { formatReading } from "../../domain/format";
import { channelName, outputName } from "../../domain/nodeView";
import { useTemperatureUnit } from "../../lib/prefs";

/** Grid of channel readings. */
export function ChannelReadings({
  channels,
  settings,
  lastKnown,
}: {
  channels: readonly Channel[];
  settings: Pick<NodeSettingsDto, "channelLabels"> | null;
  /** True when the node is not currently reporting (values are last-known, not live). */
  lastKnown: boolean;
}) {
  const unit = useTemperatureUnit();
  return (
    <dl className="readings">
      {channels.map((c) => {
        const name = channelName(settings, c.ch, c.kind, channels);
        if (c.status === "fault" || c.value === null) {
          return (
            <div key={c.ch} className="reading reading--fault">
              <dt>{name}</dt>
              <dd>No reading (sensor fault)</dd>
            </div>
          );
        }
        return (
          <div key={c.ch} className="reading">
            <dt>
              {name}
              {lastKnown ? <span className="visually-hidden"> (last known)</span> : null}
            </dt>
            <dd>{formatReading(c.kind, c.value, unit)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Device-reported indicator outputs as on/off chips. */
export function OutputStates({
  outputs,
  settings,
}: {
  outputs: readonly Output[];
  settings: Pick<NodeSettingsDto, "outputLabels"> | null;
}) {
  if (outputs.length === 0)
    return <p className="muted small">This node has no indicator outputs.</p>;
  return (
    <ul className="outputs" aria-label="Indicator outputs (reported by the device)">
      {outputs.map((o) => (
        <li key={o.id} className={`output-chip${o.state === "on" ? " output-chip--on" : ""}`}>
          <span className="output-chip__dot" aria-hidden="true" />
          <span>
            {outputName(settings, o.id, o.kind)}:{" "}
            <strong>
              {o.state === "on" ? "On" : "Off"}
              {o.state === "on" && o.level !== undefined ? ` (${o.level}%)` : ""}
            </strong>
          </span>
        </li>
      ))}
    </ul>
  );
}
