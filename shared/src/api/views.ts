/**
 * Read-side mapping: DynamoDB items (storage.ts) -> REST DTOs (dto.ts). Pure functions, so
 * the API Lambdas, the local API server and the device simulator's mock API all
 * render exactly the same responses from the same stored data.
 */
import { epochMsToIso, isoToEpochMs } from '../common.js';
import { COMMAND_ACK_GRACE_MS } from '../device/command.js';
import type { CommandItem, GatewayStatusItem, HistoryItem, LatestItem, OwnershipItem } from '../storage.js';
import type { z } from 'zod';
import type { CommandStatus, Connectivity, GatewaySummary, HistoryPoint, NodeDetail, NodeSummary } from './dto.js';

/**
 * Gateway summary for an owner of a node bound to that gateway (ADR-0010 §4). Only the
 * online group and the buffered count are exposed — never `fw` or `nodes` (other owners'
 * node IDs). `null` until an online/offline state is known.
 */
export function gatewaySummaryFromItem(g: GatewayStatusItem | null | undefined): GatewaySummary | null {
  if (g?.online === undefined || g.since === undefined) return null;
  return { online: g.online, since: g.since, buffered: g.buffered ?? null };
}

/** Report interval assumed before the node has sent its first `state` message. */
export const DEFAULT_REPORT_INTERVAL_S = 30;
/** Missed report intervals after which a node is no longer `online`. */
export const ONLINE_INTERVALS = 3;
/** Additional time after which a `stale` node becomes `offline`. */
export const STALE_WINDOW_MS = 10 * 60_000;

/**
 * Derives connectivity from the last time the node was seen (documented on `Connectivity`):
 * `online` within 3 report intervals, `stale` within a further 10 minutes, then `offline`;
 * `never` if nothing was ever received.
 */
export function deriveConnectivity(
  lastSeenAtMs: number | null,
  reportIntervalS: number,
  nowMs: number,
): z.infer<typeof Connectivity> {
  if (lastSeenAtMs === null) return 'never';
  const age = nowMs - lastSeenAtMs;
  const onlineMs = ONLINE_INTERVALS * reportIntervalS * 1000;
  if (age <= onlineMs) return 'online';
  if (age <= onlineMs + STALE_WINDOW_MS) return 'stale';
  return 'offline';
}

/** Builds the dashboard card for one owned node. `latest` is absent until data arrives. */
export function nodeSummaryFromItems(
  owner: OwnershipItem,
  latest: LatestItem | undefined,
  nowMs: number,
): NodeSummary {
  const lastSeenMs = latest ? isoToEpochMs(latest.lastSeenAt) : null;
  return {
    nodeId: owner.nodeId,
    displayName: owner.settings.displayName,
    gatewayId: latest?.gatewayId ?? null,
    connectivity: deriveConnectivity(lastSeenMs, latest?.reportIntervalS ?? DEFAULT_REPORT_INTERVAL_S, nowMs),
    lastSeenAt: latest?.lastSeenAt ?? null,
    latest:
      latest?.ts !== undefined && latest.rxTs !== undefined && latest.seq !== undefined && latest.channels
        ? { ts: latest.ts, rxTs: latest.rxTs, seq: latest.seq, channels: latest.channels }
        : null,
    control:
      latest?.controlTsMs !== undefined && latest.mode && latest.outputs && latest.faults
        ? { ts: epochMsToIso(latest.controlTsMs), mode: latest.mode, outputs: latest.outputs, faults: latest.faults }
        : null,
    hiddenChannels: owner.settings.hiddenChannels ?? [],
  };
}

/**
 * Builds the node detail view. `gateway` must be the STATUS item of the gateway named by
 * the node's META binding (not by LATEST or any client input), so an owner only ever sees
 * the gateway their own node is bound to.
 */
export function nodeDetailFromItems(
  owner: OwnershipItem,
  latest: LatestItem | undefined,
  nowMs: number,
  gateway?: GatewayStatusItem | null,
): NodeDetail {
  const device =
    latest?.stateTsMs !== undefined &&
    latest.fw !== undefined &&
    latest.proto !== undefined &&
    latest.caps &&
    latest.rules &&
    latest.reportIntervalS !== undefined
      ? {
          ts: epochMsToIso(latest.stateTsMs),
          fw: latest.fw,
          proto: latest.proto,
          caps: latest.caps,
          rules: latest.rules,
          reportIntervalS: latest.reportIntervalS,
        }
      : null;
  return {
    ...nodeSummaryFromItems(owner, latest, nowMs),
    claimedAt: owner.claimedAt,
    device,
    settings: owner.settings,
    gateway: gatewaySummaryFromItem(gateway),
  };
}

/** Maps one stored history item to its API point. */
export function historyPointFromItem(h: HistoryItem): z.infer<typeof HistoryPoint> {
  return {
    ts: h.ts,
    rxTs: h.rxTs,
    src: h.src,
    seq: h.seq,
    mode: h.mode,
    channels: h.channels,
    outputs: h.outputs,
    faults: h.faults,
  };
}

/**
 * Maps a stored command to its API status, deriving `timeout` for a still-pending command
 * once `expiresAt + COMMAND_ACK_GRACE_MS` has passed.
 */
export function commandStatusFromItem(c: CommandItem, nowMs: number): CommandStatus {
  const timedOut = c.status === 'pending' && nowMs > isoToEpochMs(c.expiresAt) + COMMAND_ACK_GRACE_MS;
  return {
    cmdId: c.cmdId,
    nodeId: c.nodeId,
    type: c.type,
    command: c.params,
    status: timedOut ? 'timeout' : c.status,
    reason: c.reason ?? null,
    origin: c.origin ?? null,
    createdAt: c.createdAt,
    expiresAt: c.expiresAt,
    ackedAt: c.ackedAt ?? null,
    reportedState: c.reportedState ?? null,
  };
}
