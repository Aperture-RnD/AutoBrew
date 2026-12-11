/**
 * Dashboard card for one node: latest readings, mode, indicator states, last update and a
 * stale/offline indicator. Everything shown is device-reported data from the API.
 */
import { Link } from "react-router";
import type { NodeSummaryDto } from "../../api/endpoints";
import { formatReading } from "../../domain/format";
import { deriveAlerts, visibleChannels } from "../../domain/nodeView";
import { useTemperatureUnit } from "../../lib/prefs";
import { ConnectivityBadge, LastSeen } from "../ui";
import { AlertList } from "./Alerts";
import { ChannelReadings, OutputStates } from "./Readings";

/** One node on the dashboard. */
export function NodeCard({ node }: { node: NodeSummaryDto }) {
  const unit = useTemperatureUnit();
  const notLive = node.connectivity !== "online";
  const alerts = deriveAlerts({
    channels: node.latest?.channels ?? null,
    faults: node.control?.faults ?? null,
    rules: null, // rules are only in the detail view
    mode: node.control?.mode ?? null,
    settings: null,
    format: (k, v) => formatReading(k, v, unit),
    hiddenChannels: node.hiddenChannels ?? [],
  });
  const headingId = `node-${node.nodeId}-title`;

  return (
    <article className="card node-card" aria-labelledby={headingId}>
      <div className="node-card__head">
        <div>
          <h2 id={headingId}>{node.displayName}</h2>
          <span className="small muted mono">{node.nodeId}</span>
        </div>
        <ConnectivityBadge connectivity={node.connectivity} />
      </div>

      {node.connectivity === "stale" || node.connectivity === "offline" ? (
        <p className="callout callout--warning small">
          {node.connectivity === "stale"
            ? "This node hasn't reported recently. Readings below are the last known values."
            : "This node is offline. Readings below are the last known values."}
        </p>
      ) : null}

      {node.latest ? (
        <ChannelReadings
          channels={visibleChannels(node.latest.channels, node.hiddenChannels)}
          settings={null}
          lastKnown={notLive}
        />
      ) : (
        <p className="muted">No readings received yet.</p>
      )}

      <AlertList alerts={alerts} label={`Alerts for ${node.displayName}`} />

      <div className="row">
        <span className="small muted">Mode:</span>
        {node.control ? (
          <span className="badge badge--mode">
            {node.control.mode === "auto" ? "Automatic" : "Manual"}
          </span>
        ) : (
          <span className="badge badge--neutral">Unknown</span>
        )}
      </div>
      {node.control ? <OutputStates outputs={node.control.outputs} settings={null} /> : null}

      <div className="node-card__foot">
        <span className="small muted">
          <LastSeen iso={node.lastSeenAt} />
        </span>
        <Link
          className="button button--secondary button--small"
          to={`/nodes/${encodeURIComponent(node.nodeId)}`}
        >
          View details<span className="visually-hidden"> for {node.displayName}</span>
        </Link>
      </div>
    </article>
  );
}
