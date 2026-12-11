// SPDX-License-Identifier: UNLICENSED
/**
 * Assistant retrieval (ADR-0005 "retrieval first"): before any LLM call, load the CALLER'S
 * OWN nodes and summarize their stored data into a bounded, JSON-serializable context:
 *
 *  - which nodes: ownership edges of `sub` (sub comes only from the verified token). A
 *    scoped question re-checks every requested node with the ownership GetItem, so another
 *    user's node can never enter a prompt (cross-tenant leakage, threat model TB5).
 *  - per node: LATEST (readings, mode, indicators, faults, rules), connectivity derived the
 *    same way as the dashboard, the BOUND gateway's status (from META, as on node detail)
 *    and the last 24 h of history downsampled to per-channel statistics, hourly means and
 *    gaps (outages).
 *
 * Everything here is read-only: the only store calls are GetItem, BatchGetItem and Query.
 */
import {
  CHANNEL_KINDS,
  DEFAULT_REPORT_INTERVAL_S,
  MAX_NODES_PER_USER,
  ASSISTANT_SCOPE_MAX,
  deriveConnectivity,
  gatewaySummaryFromItem,
  keys,
  type Channel,
  type HistoryItem,
  type LatestItem,
  type OwnershipItem,
} from "@autobrew/shared";
import { nodeNotFound } from "./http.ts";
import type { ApiStore } from "./ports.ts";

/** History window summarized for the model. */
export const HISTORY_WINDOW_MS = 24 * 3_600_000;
/** The window is read as this many slices, newest first, one page each. */
export const HISTORY_SLICES = 3;
/** Items per slice query (one DynamoDB page; 8 h at a 30 s interval is 960). */
export const HISTORY_SLICE_LIMIT = 1000;
/** Hourly buckets in the downsampled series. */
export const HOURLY_BUCKETS = 24;
/** Max gaps reported per node. */
export const MAX_GAPS = 5;

/** One channel as the model sees it. `label` is the owner's label (untrusted text). */
export interface ChannelContext {
  ch: number;
  label: string | null;
  kind: string;
  unit: string;
  value: number | null;
  status: "ok" | "fault";
}

/** Per-channel statistics over the history window (ok readings only). */
export interface ChannelStats {
  ch: number;
  label: string | null;
  kind: string;
  unit: string;
  min: number | null;
  max: number | null;
  mean: number | null;
  first: number | null;
  last: number | null;
  okReadings: number;
  faultReadings: number;
}

/** A period without readings longer than the expected reporting gap. */
export interface Gap {
  from: string;
  to: string;
  minutes: number;
}

/** Downsampled history of one node. */
export interface HistoryContext {
  from: string;
  to: string;
  readings: number;
  /** Readings recovered from the gateway's offline buffer (src = backfill). */
  backfilledReadings: number;
  /** True when a slice hit its page limit (very fast reporting): stats are partial. */
  truncated: boolean;
  channels: ChannelStats[];
  /** Hourly means per channel, keyed `ch<N>`; hours without data are omitted. */
  hourly: { hour: string; means: Record<string, number> }[] | null;
  gaps: Gap[];
}

/** Everything the model may know about one node. Field names are the citation vocabulary. */
export interface NodeContext {
  nodeId: string;
  name: string;
  connectivity: "online" | "stale" | "offline" | "never";
  lastSeenAt: string | null;
  latest: { ts: string; ageMinutes: number; channels: ChannelContext[] } | null;
  mode: "auto" | "manual" | null;
  outputs: { id: number; label: string | null; kind: string; state: string; level?: number }[];
  faults: string[];
  rules: {
    output: number;
    ch: number;
    trigger: string;
    low: number | null;
    high: number | null;
    hysteresis: number;
    enabled: boolean;
  }[];
  gateway: { online: boolean; since: string; buffered: number | null } | null;
  history24h: HistoryContext | null;
}

/** The retrieved context for one question. */
export interface AssistantContext {
  generatedAt: string;
  nodes: NodeContext[];
  /** Owned nodes left out because the question was not scoped and the cap was reached. */
  omittedNodes: number;
}

/** Rounds to the kind's display precision (also strips float noise like 19.499999). */
export function roundForKind(kind: string, v: number): number {
  const d =
    (CHANNEL_KINDS as Record<string, { decimals: number } | undefined>)[kind]?.decimals ?? 4;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

/** Label for a channel/output from the owner's settings, or null. */
function channelLabel(o: OwnershipItem, ch: number): string | null {
  return o.settings.channelLabels.find((l) => l.ch === ch)?.label ?? null;
}
function outputLabel(o: OwnershipItem, id: number): string | null {
  return o.settings.outputLabels.find((l) => l.id === id)?.label ?? null;
}

/** True if the owner hid this channel (no sensor fitted on this node, Names and labels). */
function isHidden(o: OwnershipItem, ch: number): boolean {
  return o.settings.hiddenChannels?.includes(ch) ?? false;
}

/**
 * Maps stored channels to the model's view (adds the owner's labels). Hidden channels are
 * left out, so the model never reports a sensor that isn't fitted as faulty.
 */
function channelsOf(o: OwnershipItem, chans: readonly Channel[]): ChannelContext[] {
  return chans
    .filter((c) => !isHidden(o, c.ch))
    .map((c) => ({
      ch: c.ch,
      label: channelLabel(o, c.ch),
      kind: c.kind,
      unit: c.unit,
      value: c.value === null ? null : roundForKind(c.kind, c.value),
      status: c.status,
    }));
}

/**
 * Reads the history window as {@link HISTORY_SLICES} slices, NEWEST first, one page each,
 * so a node that reports unusually fast still has its most recent data summarized (a
 * single ascending query capped at 1000 items would only cover the oldest hours).
 */
async function readHistory(
  store: ApiStore,
  nodeId: string,
  nowMs: number,
): Promise<{ items: HistoryItem[]; truncated: boolean }> {
  const slice = HISTORY_WINDOW_MS / HISTORY_SLICES;
  const pages = await Promise.all(
    Array.from({ length: HISTORY_SLICES }, (_unused, i) => {
      const to = nowMs - i * slice;
      const from = to - slice;
      return store.queryHistory(nodeId, {
        fromSk: keys.nodeHistory(nodeId, from).sk,
        // BETWEEN is inclusive: stop 1 ms before the next (newer) slice starts.
        toSk: keys.nodeHistory(nodeId, i === 0 ? to : to - 1).sk,
        limit: HISTORY_SLICE_LIMIT,
      });
    }),
  );
  const items = pages
    .flatMap((p) => p.items)
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { items, truncated: pages.some((p) => p.lastSk !== null) };
}

/** Summarizes history items into statistics, hourly means and gaps. */
export function summarizeHistory(
  o: OwnershipItem,
  items: readonly HistoryItem[],
  truncated: boolean,
  nowMs: number,
  reportIntervalS: number,
): HistoryContext | null {
  const fromMs = nowMs - HISTORY_WINDOW_MS;
  if (items.length === 0) return null;

  // Per-channel accumulators.
  const acc = new Map<
    number,
    { kind: string; unit: string; ok: number[]; faults: number; first: number | null }
  >();
  // Hourly buckets: index 0 = oldest hour of the window.
  const hourMs = HISTORY_WINDOW_MS / HOURLY_BUCKETS;
  const buckets = Array.from({ length: HOURLY_BUCKETS }, () => new Map<number, number[]>());
  let backfilled = 0;
  for (const it of items) {
    if (it.src === "backfill") backfilled++;
    const t = Date.parse(it.ts);
    const b = Math.min(HOURLY_BUCKETS - 1, Math.max(0, Math.floor((t - fromMs) / hourMs)));
    for (const c of it.channels) {
      if (isHidden(o, c.ch)) continue; // no sensor fitted: not part of the history summary
      let a = acc.get(c.ch);
      if (a === undefined) {
        a = { kind: c.kind, unit: c.unit, ok: [], faults: 0, first: null };
        acc.set(c.ch, a);
      }
      if (c.status === "ok" && c.value !== null) {
        a.ok.push(c.value);
        a.first ??= c.value;
        const bucket = buckets[b];
        if (bucket !== undefined) {
          const arr = bucket.get(c.ch) ?? [];
          arr.push(c.value);
          bucket.set(c.ch, arr);
        }
      } else {
        a.faults++;
      }
    }
  }

  const channels: ChannelStats[] = [...acc.entries()]
    .sort(([x], [y]) => x - y)
    .map(([ch, a]) => {
      const n = a.ok.length;
      const r = (v: number): number => roundForKind(a.kind, v);
      return {
        ch,
        label: channelLabel(o, ch),
        kind: a.kind,
        unit: a.unit,
        min: n === 0 ? null : r(Math.min(...a.ok)),
        max: n === 0 ? null : r(Math.max(...a.ok)),
        mean: n === 0 ? null : r(a.ok.reduce((s, v) => s + v, 0) / n),
        first: a.first === null ? null : r(a.first),
        last: n === 0 ? null : r(a.ok[n - 1] ?? 0),
        okReadings: n,
        faultReadings: a.faults,
      };
    });

  const hourly = buckets.flatMap((m, i) => {
    if (m.size === 0) return [];
    const means: Record<string, number> = {};
    for (const [ch, vals] of [...m.entries()].sort(([x], [y]) => x - y)) {
      const kind = acc.get(ch)?.kind ?? "generic";
      means[`ch${String(ch)}`] = roundForKind(kind, vals.reduce((s, v) => s + v, 0) / vals.length);
    }
    return [{ hour: new Date(fromMs + i * hourMs).toISOString(), means }];
  });

  // Gaps: longer than 3 report intervals or 5 minutes, whichever is larger, including the
  // stretch from the last reading until now (an ongoing outage).
  const minGapMs = Math.max(3 * reportIntervalS * 1000, 5 * 60_000);
  const stamps = items.map((i) => Date.parse(i.ts));
  stamps.push(nowMs);
  const gaps: Gap[] = [];
  for (let i = 1; i < stamps.length; i++) {
    const a = stamps[i - 1] ?? 0;
    const b = stamps[i] ?? 0;
    if (b - a > minGapMs) {
      gaps.push({
        from: new Date(a).toISOString(),
        to: new Date(b).toISOString(),
        minutes: Math.round((b - a) / 60_000),
      });
    }
  }
  gaps.sort((x, y) => y.minutes - x.minutes);

  return {
    from: new Date(fromMs).toISOString(),
    to: new Date(nowMs).toISOString(),
    readings: items.length,
    backfilledReadings: backfilled,
    truncated,
    channels,
    hourly,
    gaps: gaps.slice(0, MAX_GAPS),
  };
}

/** Builds one node's context from its stored items. */
async function nodeContext(
  store: ApiStore,
  o: OwnershipItem,
  latest: LatestItem | undefined,
  nowMs: number,
): Promise<NodeContext> {
  // Gateway from META (provisioning binding), never from LATEST or client input, exactly
  // like the node detail route (ADR-0010 §4).
  const metaP = store.getMeta(o.nodeId);
  const histP = readHistory(store, o.nodeId, nowMs);
  const meta = await metaP;
  const gw = meta === null ? null : await store.getGatewayStatus(meta.gatewayId);
  const hist = await histP;
  const interval = latest?.reportIntervalS ?? DEFAULT_REPORT_INTERVAL_S;
  const lastSeenMs = latest ? Date.parse(latest.lastSeenAt) : null;
  return {
    nodeId: o.nodeId,
    name: o.settings.displayName,
    connectivity: deriveConnectivity(lastSeenMs, interval, nowMs),
    lastSeenAt: latest?.lastSeenAt ?? null,
    latest:
      latest?.ts !== undefined && latest.channels !== undefined
        ? {
            ts: latest.ts,
            ageMinutes: Math.max(0, Math.round((nowMs - Date.parse(latest.ts)) / 60_000)),
            channels: channelsOf(o, latest.channels),
          }
        : null,
    mode: latest?.mode ?? null,
    outputs: (latest?.outputs ?? []).map((x) => ({
      id: x.id,
      label: outputLabel(o, x.id),
      kind: x.kind,
      state: x.state,
      ...(x.level === undefined ? {} : { level: x.level }),
    })),
    faults: [...(latest?.faults ?? [])],
    rules: (latest?.rules ?? []).map((r) => ({
      output: r.output,
      ch: r.ch,
      trigger: r.trigger,
      low: r.low,
      high: r.high,
      hysteresis: r.hysteresis,
      enabled: r.enabled,
    })),
    gateway: gatewaySummaryFromItem(gw),
    history24h: summarizeHistory(o, hist.items, hist.truncated, nowMs, interval),
  };
}

/**
 * Retrieves the context for one question.
 *
 * @param sub caller identity from the VERIFIED token only
 * @param scope optional node IDs; each must be owned by `sub` or this throws 404
 */
export async function retrieveAssistantContext(
  store: ApiStore,
  sub: string,
  scope: readonly string[] | undefined,
  nowMs: number,
): Promise<AssistantContext> {
  let owned: OwnershipItem[];
  if (scope !== undefined) {
    // Same BOLA rule as every node route: not owned and nonexistent are the same 404.
    const edges = await Promise.all(scope.map((id) => store.getOwnership(sub, id)));
    if (edges.some((e) => e === null)) throw nodeNotFound();
    owned = edges.filter((e): e is OwnershipItem => e !== null);
  } else {
    owned = await store.listOwnerships(sub, MAX_NODES_PER_USER);
  }
  const latest = await store.batchGetLatest(owned.map((o) => o.nodeId));

  // Unscoped: keep the most recently seen nodes (never-seen ones last), up to the cap.
  let omitted = 0;
  if (owned.length > ASSISTANT_SCOPE_MAX) {
    owned = [...owned].sort((a, b) => {
      const la = latest.get(a.nodeId)?.lastSeenAt ?? "";
      const lb = latest.get(b.nodeId)?.lastSeenAt ?? "";
      return la < lb ? 1 : la > lb ? -1 : 0;
    });
    omitted = owned.length - ASSISTANT_SCOPE_MAX;
    owned = owned.slice(0, ASSISTANT_SCOPE_MAX);
  }

  const nodes = await Promise.all(
    owned.map((o) => nodeContext(store, o, latest.get(o.nodeId), nowMs)),
  );
  return { generatedAt: new Date(nowMs).toISOString(), nodes, omittedNodes: omitted };
}
