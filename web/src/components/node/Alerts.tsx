/** Alert list for a node (faults, missing readings, out-of-band readings, staleness). */
import type { NodeAlert } from "../../domain/nodeView";

/** Renders derived alerts; nothing when there are none. */
export function AlertList({ alerts, label }: { alerts: readonly NodeAlert[]; label: string }) {
  if (alerts.length === 0) return null;
  return (
    <ul className="alert-list" aria-label={label}>
      {alerts.map((a) => (
        <li
          key={a.id}
          className={`callout callout--${a.severity === "info" ? "info" : a.severity}`}
        >
          <span className="visually-hidden">
            {a.severity === "critical" ? "Problem: " : "Alert: "}
          </span>
          {a.message}
        </li>
      ))}
    </ul>
  );
}
