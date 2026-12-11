/**
 * Node detail: status (incl. the bound gateway's connectivity, ADR-0010), alerts, readings,
 * control (mode/indicators), alert rules, history, recent commands, settings, device info,
 * pairing, and release. Each section loads and
 * fails independently, so one bad response never blanks the whole page.
 *
 * Commands always target the node in the URL (one runner per page, bound to that nodeId),
 * so a command for this node can never be sent to another.
 */
import { useState } from "react";
import type { SyntheticEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { NodeId } from "@autobrew/shared";
import { isNotFound } from "../api/describeError";
import type { NodeDetailDto } from "../api/endpoints";
import { useCommands, useNode, useReleaseNode, useUpdateSettings } from "../api/queries";
import { describeCommand, REJECT_TEXT } from "../commands/describe";
import { useCommandRunner } from "../commands/useCommandRunner";
import { AlertList } from "../components/node/Alerts";
import { ControlPanel } from "../components/node/ControlPanel";
import { GatewayOfflineNote, GatewayStatus } from "../components/node/GatewayStatus";
import { HistoryPanel } from "../components/node/HistoryPanel";
import { PairingPanel } from "../components/node/PairingPanel";
import { ChannelReadings, OutputStates } from "../components/node/Readings";
import { RulesPanel } from "../components/node/RulesPanel";
import {
  Callout,
  ConnectivityBadge,
  ErrorState,
  Field,
  LastSeen,
  Loading,
  PageTitle,
} from "../components/ui";
import { formatDateTime, formatReading } from "../domain/format";
import {
  channelName,
  deriveAlerts,
  labelExample,
  outputName,
  visibleChannels,
} from "../domain/nodeView";
import { useTemperatureUnit } from "../lib/prefs";

export function NodeDetailPage() {
  const { nodeId = "" } = useParams();
  if (!NodeId.safeParse(nodeId).success) {
    return (
      <>
        <PageTitle title="Node not found">Node not found</PageTitle>
        <p>
          That isn't a valid node ID. <Link to="/dashboard">Back to the dashboard</Link>
        </p>
      </>
    );
  }
  return <NodeDetail nodeId={nodeId} />;
}

function NodeDetail({ nodeId }: { nodeId: string }) {
  const node = useNode(nodeId);
  const runner = useCommandRunner(nodeId);
  const unit = useTemperatureUnit();

  if (node.isPending) return <Loading label="Loading node…" />;
  if (node.isError && !node.data) {
    if (isNotFound(node.error)) {
      return (
        <>
          <PageTitle title="Node not found">Node not found</PageTitle>
          <p>
            This node isn't on your account. <Link to="/dashboard">Back to the dashboard</Link>
          </p>
        </>
      );
    }
    return (
      <>
        <PageTitle title="Node">Node {nodeId}</PageTitle>
        <ErrorState
          error={node.error}
          onRetry={() => void node.refetch()}
          context="Couldn't load this node"
        />
      </>
    );
  }
  const n: NodeDetailDto = node.data;
  const caps = n.device?.caps ?? null;
  const rules = n.device?.rules ?? null;
  // Channels the owner marked as "no sensor fitted" are left out of readings, charts, alerts.
  const hidden = n.settings.hiddenChannels ?? [];
  const chartCaps = caps ? { ...caps, channels: visibleChannels(caps.channels, hidden) } : null;
  const online = n.connectivity === "online";
  const alerts = deriveAlerts({
    channels: n.latest?.channels ?? null,
    faults: n.control?.faults ?? null,
    rules,
    mode: n.control?.mode ?? null,
    settings: n.settings,
    format: (k, v) => formatReading(k, v, unit),
    hiddenChannels: hidden,
  });

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <p className="small">
            <Link to="/dashboard">← All nodes</Link>
          </p>
          <PageTitle title={n.displayName}>{n.displayName}</PageTitle>
          <p className="row">
            <ConnectivityBadge connectivity={n.connectivity} />
            <span className="small">
              <LastSeen iso={n.lastSeenAt} prefix="Last report" />
            </span>
            <span className="small muted mono">{n.nodeId}</span>
          </p>
          <p className="row">
            <GatewayStatus gateway={n.gateway} />
          </p>
          <p className="small">
            <Link to={`/assistant?node=${encodeURIComponent(n.nodeId)}`}>
              Ask the assistant about this node
            </Link>
          </p>
        </div>
      </div>

      {node.isRefetchError ? (
        <ErrorState
          error={node.error}
          onRetry={() => void node.refetch()}
          context="Couldn't refresh; showing the last data we received"
        />
      ) : null}
      {n.connectivity === "stale" || n.connectivity === "offline" ? (
        <Callout
          tone="warning"
          title={n.connectivity === "stale" ? "Not reporting recently" : "Offline"}
          role="status"
        >
          <p>
            The latest values below are from <LastSeen iso={n.lastSeenAt} prefix="" />, not live. If
            the gateway lost its internet connection, readings it buffered will appear in the
            history once it reconnects.
          </p>
          <GatewayOfflineNote gateway={n.gateway} />
        </Callout>
      ) : null}
      <AlertList alerts={alerts} label="Alerts" />

      <div className="detail-grid">
        <div className="stack">
          <section className="card stack" aria-labelledby="readings-title">
            <h2 id="readings-title">Latest readings</h2>
            {n.latest ? (
              <>
                <ChannelReadings
                  channels={visibleChannels(n.latest.channels, hidden)}
                  settings={n.settings}
                  lastKnown={!online}
                />
                <p className="small muted">Measured {formatDateTime(n.latest.ts)}</p>
              </>
            ) : (
              <p className="muted">No readings received yet.</p>
            )}
            {n.control ? (
              <>
                <h3>Indicators (reported)</h3>
                <OutputStates outputs={n.control.outputs} settings={n.settings} />
              </>
            ) : null}
          </section>
          <HistoryPanel
            nodeId={nodeId}
            caps={chartCaps}
            rules={rules ?? []}
            settings={n.settings}
          />
        </div>
        <div className="stack">
          <ControlPanel
            nodeName={n.displayName}
            caps={caps}
            control={n.control}
            settings={n.settings}
            online={online}
            run={runner.run}
            send={(cmd) => void runner.send(cmd)}
            reset={runner.reset}
          />
          <RulesPanel
            caps={caps}
            rules={rules}
            settings={n.settings}
            run={runner.run}
            send={(cmd) => void runner.send(cmd)}
          />
          <RecentCommands nodeId={nodeId} detail={n} />
          <SettingsPanel detail={n} />
          <DeviceInfo detail={n} />
          {n.connectivity === "never" ? (
            <PairingPanel
              nodeId={nodeId}
              nodeName={n.displayName}
              connectivity={n.connectivity}
              outputs={caps?.outputs ?? []}
            />
          ) : (
            <details className="card">
              <summary>Pair this node again</summary>
              <PairingPanel
                nodeId={nodeId}
                nodeName={n.displayName}
                connectivity={n.connectivity}
                outputs={caps?.outputs ?? []}
              />
            </details>
          )}
          <ReleaseNode nodeId={nodeId} name={n.displayName} />
        </div>
      </div>
    </div>
  );
}

/** The node's recent commands with their device-reported outcome. */
function RecentCommands({ nodeId, detail }: { nodeId: string; detail: NodeDetailDto }) {
  const cmds = useCommands(nodeId);
  const outputs = detail.device?.caps.outputs ?? [];
  return (
    <section className="card stack" aria-labelledby="cmds-title">
      <h2 id="cmds-title">Recent commands</h2>
      {cmds.isPending ? (
        <Loading label="Loading commands…" />
      ) : cmds.isError ? (
        <ErrorState
          error={cmds.error}
          onRetry={() => void cmds.refetch()}
          context="Couldn't load commands"
        />
      ) : cmds.data.items.length === 0 ? (
        <p className="muted">No commands sent yet.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Command</th>
                <th scope="col">Result</th>
                <th scope="col">Sent</th>
              </tr>
            </thead>
            <tbody>
              {cmds.data.items.slice(0, 10).map((c) => (
                <tr key={c.cmdId}>
                  <td>{describeCommand(c.command, outputs, detail.settings)}</td>
                  <td>
                    {c.status === "applied"
                      ? "Confirmed"
                      : c.status === "pending"
                        ? "Waiting for confirmation"
                        : c.status === "timeout"
                          ? "No confirmation (timed out)"
                          : `Rejected: ${c.reason ? REJECT_TEXT[c.reason] : "no reason given"}`}
                  </td>
                  <td>{formatDateTime(c.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Cloud-side names and labels (never sent to the device). */
function SettingsPanel({ detail }: { detail: NodeDetailDto }) {
  const update = useUpdateSettings(detail.nodeId);
  const caps = detail.device?.caps;
  const [name, setName] = useState(detail.settings.displayName);
  const [chLabels, setChLabels] = useState<Record<number, string>>(() =>
    Object.fromEntries(detail.settings.channelLabels.map((l) => [l.ch, l.label])),
  );
  const [outLabels, setOutLabels] = useState<Record<number, string>>(() =>
    Object.fromEntries(detail.settings.outputLabels.map((l) => [l.id, l.label])),
  );
  const [hiddenCh, setHiddenCh] = useState<ReadonlySet<number>>(
    () => new Set(detail.settings.hiddenChannels ?? []),
  );
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  /** Trims labels and drops empty ones (empty = use the default name). */
  const clean = (m: Record<number, string>) =>
    Object.entries(m)
      .map(([k, v]) => ({ key: Number(k), label: v.trim() }))
      .filter((x) => x.label.length > 0);

  function onSubmit(e: SyntheticEvent) {
    e.preventDefault();
    setSaved(false);
    const displayName = name.trim();
    if (displayName.length === 0 || displayName.length > 64) {
      setError("Enter a name of 1 to 64 characters.");
      return;
    }
    const tooLong = [...clean(chLabels), ...clean(outLabels)].some((x) => x.label.length > 32);
    if (tooLong) {
      setError("Labels can be at most 32 characters.");
      return;
    }
    setError(null);
    update.mutate(
      {
        displayName,
        channelLabels: clean(chLabels).map((x) => ({ ch: x.key, label: x.label })),
        outputLabels: clean(outLabels).map((x) => ({ id: x.key, label: x.label })),
        hiddenChannels: [...hiddenCh].sort((a, b) => a - b),
      },
      {
        onSuccess: () => {
          setSaved(true);
        },
      },
    );
  }

  return (
    <section className="card stack" aria-labelledby="settings-title">
      <h2 id="settings-title">Names and labels</h2>
      <form className="form" onSubmit={onSubmit} noValidate>
        <Field
          label="Node name"
          value={name}
          maxLength={64}
          onChange={(e) => {
            setName(e.target.value);
          }}
          error={error}
        />
        {caps?.channels.map((c, _i, all) => (
          <div key={`c${c.ch}`} className="stack stack--tight">
            <Field
              label={`Label for ${channelName(null, c.ch, c.kind, all)} (channel ${c.ch + 1})`}
              hint={`Optional, e.g. “${labelExample(c.ch, c.kind, all)}”.`}
              maxLength={32}
              value={chLabels[c.ch] ?? ""}
              onChange={(e) => {
                setChLabels({ ...chLabels, [c.ch]: e.target.value });
              }}
            />
            {/* Display only: hides the channel's reading, chart and "No reading" alert. */}
            <label className="row small">
              <input
                type="checkbox"
                checked={hiddenCh.has(c.ch)}
                onChange={(e) => {
                  const next = new Set(hiddenCh);
                  if (e.target.checked) next.add(c.ch);
                  else next.delete(c.ch);
                  setHiddenCh(next);
                }}
              />
              No sensor fitted here: hide {channelName(null, c.ch, c.kind, all)}
            </label>
          </div>
        ))}
        {hiddenCh.size > 0 ? (
          <p className="callout callout--info small">
            Hidden readings show no value, chart or &ldquo;No reading&rdquo; alert. The node still
            turns on an indicator for a missing sensor if an alert rule uses it: switch that rule
            off under Alert rules.
          </p>
        ) : null}
        {caps?.outputs.map((o) => (
          <Field
            key={`o${o.id}`}
            label={`Label for ${outputName(null, o.id, o.kind)}`}
            hint="Optional, e.g. “Too warm LED”."
            maxLength={32}
            value={outLabels[o.id] ?? ""}
            onChange={(e) => {
              setOutLabels({ ...outLabels, [o.id]: e.target.value });
            }}
          />
        ))}
        {update.isError ? <ErrorState error={update.error} context="Couldn't save" /> : null}
        {saved ? (
          <p className="callout callout--ok" role="status">
            Saved.
          </p>
        ) : null}
        <div>
          <button type="submit" className="button" disabled={update.isPending}>
            {update.isPending ? "Saving…" : "Save names and settings"}
          </button>
        </div>
      </form>
    </section>
  );
}

/** Device-reported configuration. */
function DeviceInfo({ detail }: { detail: NodeDetailDto }) {
  return (
    <section className="card" aria-labelledby="device-title">
      <h2 id="device-title">Device</h2>
      <dl className="kv">
        <dt>Node ID</dt>
        <dd className="mono">{detail.nodeId}</dd>
        <dt>Gateway</dt>
        <dd className="mono">{detail.gatewayId ?? "Not bound"}</dd>
        <dt>Firmware</dt>
        <dd>{detail.device?.fw ?? "Unknown"}</dd>
        <dt>Reports every</dt>
        <dd>{detail.device ? `${detail.device.reportIntervalS} s` : "Unknown"}</dd>
        <dt>Added</dt>
        <dd>{formatDateTime(detail.claimedAt)}</dd>
      </dl>
    </section>
  );
}

/** Danger zone: remove the node from this account (two-step confirmation). */
function ReleaseNode({ nodeId, name }: { nodeId: string; name: string }) {
  const release = useReleaseNode(nodeId);
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  return (
    <section className="card stack" aria-labelledby="release-title">
      <h2 id="release-title">Remove node</h2>
      <p className="small muted">
        Removes {name} from your account so it can be added to another one. You'll need its claim
        code to add it back.
      </p>
      {release.isError ? (
        <ErrorState error={release.error} context="Couldn't remove the node" />
      ) : null}
      {confirming ? (
        <div className="row">
          <button
            type="button"
            className="button button--danger"
            disabled={release.isPending}
            onClick={() => {
              release.mutate(undefined, { onSuccess: () => void navigate("/dashboard") });
            }}
          >
            Yes, remove {name}
          </button>
          <button
            type="button"
            className="button button--secondary"
            onClick={() => {
              setConfirming(false);
            }}
          >
            Cancel
          </button>
        </div>
      ) : (
        <div>
          <button
            type="button"
            className="button button--secondary"
            onClick={() => {
              setConfirming(true);
            }}
          >
            Remove from my account
          </button>
        </div>
      )}
    </section>
  );
}
