/** History section: range picker + one chart per reported channel. Fails safe per section. */
import { useState } from "react";
import type { Capabilities, Rule } from "@autobrew/shared";
import type { NodeSettingsDto } from "../../api/endpoints";
import { useHistory } from "../../api/queries";
import { channelName } from "../../domain/nodeView";
import { ErrorState, Loading } from "../ui";
import { HistoryChart } from "./HistoryChart";

const RANGES = [
  { key: "6h", label: "6 hours", ms: 6 * 3_600_000 },
  { key: "24h", label: "24 hours", ms: 24 * 3_600_000 },
  { key: "7d", label: "7 days", ms: 7 * 86_400_000 },
] as const;

export function HistoryPanel({
  nodeId,
  caps,
  rules,
  settings,
}: {
  nodeId: string;
  caps: Capabilities | null;
  rules: readonly Rule[];
  settings: NodeSettingsDto;
}) {
  const [rangeKey, setRangeKey] = useState<(typeof RANGES)[number]["key"]>("6h");
  const range = RANGES.find((r) => r.key === rangeKey) ?? RANGES[0];
  const history = useHistory(nodeId, range.key, range.ms);
  // End of the charted window = when this data was fetched (stable across re-renders).
  const toMs = history.dataUpdatedAt;

  return (
    <section className="card stack" aria-labelledby="history-title">
      <div className="page-header">
        <h2 id="history-title">History</h2>
        <div className="segmented" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={r.key === rangeKey}
              onClick={() => {
                setRangeKey(r.key);
              }}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>
      {history.isPending ? (
        <Loading label="Loading history…" />
      ) : history.isError ? (
        <ErrorState
          error={history.error}
          onRetry={() => void history.refetch()}
          context="Couldn't load history"
        />
      ) : caps === null ? (
        <p className="muted">This node hasn't reported which sensors it has yet.</p>
      ) : (
        <>
          {history.data.truncated ? (
            <p className="callout callout--info small">
              Showing the first part of this range only. Pick a shorter range for full detail.
            </p>
          ) : null}
          {caps.channels.map((c) => (
            <HistoryChart
              key={c.ch}
              ch={c.ch}
              kind={c.kind}
              name={channelName(settings, c.ch, c.kind, caps.channels)}
              points={history.data.items}
              rules={rules}
              fromMs={toMs - range.ms}
              toMs={toMs}
            />
          ))}
        </>
      )}
    </section>
  );
}
