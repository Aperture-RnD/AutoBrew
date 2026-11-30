/**
 * DynamoDB single-table contract (ADR-0003): key builders, item schemas, and the PURE
 * mapping from validated MQTT messages to item attributes. Both the AWS ingest Lambda
 * (behind the IoT Rule) and the local rule-bridge import these functions, so local and
 * cloud storage are identical. No AWS SDK here: adapters turn the returned "patches"
 * into PutItem/UpdateItem calls with the documented condition expressions.
 *
 * Keys (pk / sk):
 *   NODE#<nodeId> / META            provisioning + binding + claim hash + cmd seq counter
 *   NODE#<nodeId> / LATEST          current status (guarded by timestamps, see below)
 *   NODE#<nodeId> / TS#<iso>        history, one item per reading (src=live|backfill)
 *   NODE#<nodeId> / CMD#<cmdId>     command + ack state
 *   USER#<sub>    / NODE#<nodeId>   ownership + owner's settings (BOLA check = GetItem)
 *   GW#<gatewayId> / STATUS         gateway connectivity (ADR-0010), timestamp-guarded
 *   GW#<gatewayId> / EV#<iso>       one item per online/offline transition (TTL 90 d)
 * GSI1 (sparse, META only): gsi1pk = GW#<gatewayId>, gsi1sk = NODE#<nodeId>.
 */
import { z } from 'zod';
import { EpochMs, IsoTimestamp, U32, epochMsToIso } from './common.js';
import { CorrelationId, GatewayId, NodeId, UserSub } from './ids.js';
import { CommandSeq, CommandTypeSchema, RedactedCommandParams } from './device/command.js';
import type { CommandAck, GatewayStatus, PresenceEvent, Reading, State, Telemetry } from './device/messages.js';
import { RejectReasonSchema } from './device/messages.js';
import {
  Capabilities,
  ChannelList,
  FaultList,
  FirmwareVersion,
  Mode,
  OutputList,
  ReportIntervalS,
  ReportedControlState,
  RuleList,
} from './device/model.js';
import { NodeSettings } from './api/settings.js';

/** History retention (DynamoDB TTL). Brewing batches last weeks; keep > 1 year. */
export const HISTORY_TTL_DAYS = 400;
/** Command record retention. */
export const COMMAND_TTL_DAYS = 30;
/** Gateway outage history retention (ADR-0010). */
export const GATEWAY_EVENT_TTL_DAYS = 90;

/** Key builders. IDs are validated upstream; these never accept `#` (ID alphabet excludes it). */
export const keys = {
  nodeMeta: (nodeId: string) => ({ pk: `NODE#${nodeId}`, sk: 'META' }),
  nodeLatest: (nodeId: string) => ({ pk: `NODE#${nodeId}`, sk: 'LATEST' }),
  nodeHistory: (nodeId: string, tsMs: number) => ({ pk: `NODE#${nodeId}`, sk: `TS#${epochMsToIso(tsMs)}` }),
  nodeCommand: (nodeId: string, cmdId: string) => ({ pk: `NODE#${nodeId}`, sk: `CMD#${cmdId}` }),
  ownership: (sub: string, nodeId: string) => ({ pk: `USER#${sub}`, sk: `NODE#${nodeId}` }),
  /** Prefixes for Query `begins_with`. */
  historyPrefix: 'TS#',
  commandPrefix: 'CMD#',
  userNodesPrefix: 'NODE#',
  gatewayIndexPk: (gatewayId: string) => `GW#${gatewayId}`,
  /**
   * Gateway connectivity (ADR-0010). The table partition `GW#<id>` and the GSI1 partition
   * `GW#<id>` are different key spaces and never collide: GW# items carry no `gsi1pk`, so
   * they are not projected into GSI1.
   */
  gatewayStatus: (gatewayId: string) => ({ pk: `GW#${gatewayId}`, sk: 'STATUS' }),
  gatewayEvent: (gatewayId: string, tsMs: number) => ({ pk: `GW#${gatewayId}`, sk: `EV#${epochMsToIso(tsMs)}` }),
  gatewayEventPrefix: 'EV#',
} as const;

/** NODE#id / META — created at manufacturing/provisioning time, never by device traffic. */
export const NodeMetaItem = z.strictObject({
  pk: z.string().max(64),
  sk: z.literal('META'),
  nodeId: NodeId,
  /** Gateway allowed to publish for this node; ingest drops traffic from any other gateway. */
  gatewayId: GatewayId,
  /** Claim code verifier: `scrypt$<params>$<salt-b64>$<hash-b64>`; the code itself is never stored. */
  claimCodeHash: z.string().min(16).max(256),
  ownerSub: UserSub.optional(),
  claimedAt: IsoTimestamp.optional(),
  /** Last command seq issued by the cloud (atomic ADD on each command). */
  cmdSeq: U32,
  createdAt: IsoTimestamp,
  gsi1pk: z.string().max(64),
  gsi1sk: z.string().max(64),
});
export type NodeMetaItem = z.infer<typeof NodeMetaItem>;

/** USER#sub / NODE#id — ownership edge plus the owner's cloud-side settings. */
export const OwnershipItem = z.strictObject({
  pk: z.string().max(64),
  sk: z.string().max(64),
  nodeId: NodeId,
  claimedAt: IsoTimestamp,
  settings: NodeSettings,
});
export type OwnershipItem = z.infer<typeof OwnershipItem>;

/**
 * NODE#id / LATEST. Three independently guarded attribute groups, so an older message can
 * never clobber newer data (out-of-order QoS 1 delivery, backfill, late acks):
 *  - readings group (`channels`, `tsMs`, `ts`, `rxTs`, `seq`): written by telemetry,
 *    condition `attribute_not_exists(tsMs) OR tsMs < :ts`.
 *  - control group (`mode`, `outputs`, `faults`, `controlTsMs`; plus `rules` when written
 *    by an ack): written by telemetry, state and node acks, condition `attribute_not_exists(controlTsMs) OR controlTsMs < :ts`.
 *  - state group (`fw`, `proto`, `caps`, `rules`, `reportIntervalS`, `cmdSeqReported`,
 *    `stateTsMs`): written by `state`, condition on `stateTsMs` likewise; `state` also
 *    writes the control group under the control condition.
 * BACKFILL NEVER WRITES LATEST.
 */
export const LatestItem = z.strictObject({
  pk: z.string().max(64),
  sk: z.literal('LATEST'),
  nodeId: NodeId,
  gatewayId: GatewayId,
  tsMs: EpochMs.optional(),
  ts: IsoTimestamp.optional(),
  rxTs: IsoTimestamp.optional(),
  seq: U32.optional(),
  channels: ChannelList.optional(),
  controlTsMs: EpochMs.optional(),
  mode: Mode.optional(),
  outputs: OutputList.optional(),
  faults: FaultList.optional(),
  stateTsMs: EpochMs.optional(),
  fw: FirmwareVersion.optional(),
  proto: z.int().min(1).max(255).optional(),
  caps: Capabilities.optional(),
  rules: RuleList.optional(),
  reportIntervalS: ReportIntervalS.optional(),
  cmdSeqReported: U32.optional(),
  /** Broker/ingest time of the last message of any kind (drives online/stale). */
  lastSeenAt: IsoTimestamp,
});
export type LatestItem = z.infer<typeof LatestItem>;

/** History source: received live, or recovered from the gateway's offline buffer. */
export const HistorySource = z.enum(['live', 'backfill']);
export type HistorySource = z.infer<typeof HistorySource>;

/** NODE#id / TS#<iso> — one stored reading. Put with `attribute_not_exists(sk)` (idempotent). */
export const HistoryItem = z.strictObject({
  pk: z.string().max(64),
  sk: z.string().max(64),
  nodeId: NodeId,
  gatewayId: GatewayId,
  src: HistorySource,
  ts: IsoTimestamp,
  rxTs: IsoTimestamp,
  ingestedAt: IsoTimestamp,
  seq: U32,
  mode: Mode,
  channels: ChannelList,
  outputs: OutputList,
  faults: FaultList,
  batchId: CorrelationId.optional(),
  /** Epoch seconds (DynamoDB TTL attribute). */
  ttl: z.int().positive(),
});
export type HistoryItem = z.infer<typeof HistoryItem>;

/** Command status as stored and as returned by the API. `timeout` is derived at read time. */
export const StoredCommandStatus = z.enum(['pending', 'applied', 'rejected']);

/** NODE#id / CMD#<cmdId>. */
export const CommandItem = z.strictObject({
  pk: z.string().max(64),
  sk: z.string().max(64),
  cmdId: CorrelationId,
  nodeId: NodeId,
  seq: CommandSeq,
  type: CommandTypeSchema,
  /** Command parameters with the pairing passkey removed (`redactCommandParams`). */
  params: RedactedCommandParams,
  status: StoredCommandStatus,
  requestedBy: UserSub,
  createdAt: IsoTimestamp,
  expiresAt: IsoTimestamp,
  ackedAt: IsoTimestamp.optional(),
  origin: z.enum(['node', 'gateway']).optional(),
  reason: RejectReasonSchema.optional(),
  reportedState: ReportedControlState.optional(),
  ttl: z.int().positive(),
});
export type CommandItem = z.infer<typeof CommandItem>;

/** Who established a gateway's online/offline state (ADR-0010 §3). */
export const GatewayPresenceSource = z.enum(['presence', 'status']);
export type GatewayPresenceSource = z.infer<typeof GatewayPresenceSource>;

/**
 * GW#<gatewayId> / STATUS — current gateway connectivity (ADR-0010). Two independently
 * guarded attribute groups, like LATEST:
 *  - online group (`online`, `since`, `onlineTsMs`, `onlineSource`): written only by the
 *    connectivity SOURCE OF TRUTH — IoT Core lifecycle events in AWS; the gateway's own
 *    status messages and MQTT Last Will locally. Condition `attribute_not_exists(onlineTsMs)
 *    OR onlineTsMs < :ts`. `since` changes only on a transition.
 *  - detail group (`fw`, `buffered`, `nodes`, `detailTsMs`): written by the gateway's
 *    status messages, condition on `detailTsMs` likewise.
 * `nodes` and `fw` are kept for operations but NEVER returned to users: the API exposes
 * only online, since and buffered, and only to owners of a node bound to this gateway.
 */
export const GatewayStatusItem = z.strictObject({
  pk: z.string().max(64),
  sk: z.literal('STATUS'),
  gatewayId: GatewayId,
  online: z.boolean().optional(),
  since: IsoTimestamp.optional(),
  onlineTsMs: EpochMs.optional(),
  onlineSource: GatewayPresenceSource.optional(),
  detailTsMs: EpochMs.optional(),
  fw: FirmwareVersion.optional(),
  buffered: U32.optional(),
  nodes: z.array(NodeId).max(8).optional(),
  /** Ingest time of the last applied update of either group. */
  lastSeenAt: IsoTimestamp,
});
export type GatewayStatusItem = z.infer<typeof GatewayStatusItem>;

/** GW#<gatewayId> / EV#<iso> — one online/offline transition. Put with `attribute_not_exists(sk)`. */
export const GatewayEventItem = z.strictObject({
  pk: z.string().max(64),
  sk: z.string().max(64),
  gatewayId: GatewayId,
  online: z.boolean(),
  ts: IsoTimestamp,
  source: GatewayPresenceSource,
  /** Readings in the gateway's offline buffer when it came back (if the same message said). */
  buffered: U32.optional(),
  /** IoT Core disconnect reason (presence source only), e.g. `CONNECTION_LOST`. */
  reason: z.string().regex(/^[A-Z_]{1,64}$/).optional(),
  ingestedAt: IsoTimestamp,
  /** Epoch seconds (DynamoDB TTL attribute), GATEWAY_EVENT_TTL_DAYS after the event. */
  ttl: z.int().positive(),
});
export type GatewayEventItem = z.infer<typeof GatewayEventItem>;

/* ------------------------------- pure mapping functions ------------------------------- */

/** True if an incoming timestamp should replace the stored one (strictly newer wins). */
export function shouldReplace(existingTsMs: number | undefined, incomingTsMs: number): boolean {
  return existingTsMs === undefined || incomingTsMs > existingTsMs;
}

/** Epoch seconds `days` after `fromMs` (DynamoDB TTL). */
export function ttlAfterDays(fromMs: number, days: number): number {
  return Math.floor(fromMs / 1000) + days * 86_400;
}

/** Maps one reading (live telemetry or a backfill element) to its history item. */
export function historyItemFromReading(
  ids: { nodeId: string; gatewayId: string },
  r: Reading | Telemetry,
  src: HistorySource,
  ingestedAtMs: number,
  batchId?: string,
): HistoryItem {
  return {
    ...keys.nodeHistory(ids.nodeId, r.ts),
    nodeId: ids.nodeId,
    gatewayId: ids.gatewayId,
    src,
    ts: epochMsToIso(r.ts),
    rxTs: epochMsToIso(r.rxTs),
    ingestedAt: epochMsToIso(ingestedAtMs),
    seq: r.seq,
    mode: r.mode,
    channels: r.channels,
    outputs: r.outputs,
    faults: r.faults,
    ...(batchId === undefined ? {} : { batchId }),
    // TTL counts from the reading time so backfilled data expires on the same schedule.
    ttl: ttlAfterDays(r.ts, HISTORY_TTL_DAYS),
  };
}

/** A LATEST update: attributes to SET, guarded by `guardAttr < guardValue` (or absent). */
export interface LatestPatch {
  guardAttr: 'tsMs' | 'controlTsMs' | 'stateTsMs';
  guardValue: number;
  set: Partial<LatestItem>;
}

/**
 * In-memory equivalent of the conditional UpdateItem an adapter performs for a
 * {@link LatestPatch}: applies `patch.set` only if `guardAttr` is absent or strictly older
 * than `guardValue`. Used by the local stack, the device simulator's mock API and tests,
 * so they reproduce the exact DynamoDB semantics. Returns the new item (or the unchanged
 * one) and whether the patch was applied. Does not mutate `current`.
 *
 * Note: `lastSeenAt` is part of every patch, so it only advances when the guarded group is
 * written; adapters that also track "any message seen" may set it unconditionally.
 */
export function applyLatestPatch(
  current: LatestItem | undefined,
  ids: { nodeId: string; gatewayId: string },
  patch: LatestPatch,
): { item: LatestItem; applied: boolean } {
  const base: LatestItem = current ?? {
    ...keys.nodeLatest(ids.nodeId),
    sk: 'LATEST',
    nodeId: ids.nodeId,
    gatewayId: ids.gatewayId,
    lastSeenAt: epochMsToIso(patch.guardValue),
  };
  if (!shouldReplace(base[patch.guardAttr], patch.guardValue)) return { item: base, applied: false };
  return { item: { ...base, ...patch.set }, applied: true };
}

/** LATEST patches for live telemetry: readings group + control group. */
export function latestPatchesFromTelemetry(t: Telemetry, ingestedAtMs: number): LatestPatch[] {
  const lastSeenAt = epochMsToIso(ingestedAtMs);
  return [
    {
      guardAttr: 'tsMs',
      guardValue: t.ts,
      set: {
        gatewayId: t.gatewayId,
        tsMs: t.ts,
        ts: epochMsToIso(t.ts),
        rxTs: epochMsToIso(t.rxTs),
        seq: t.seq,
        channels: t.channels,
        lastSeenAt,
      },
    },
    {
      guardAttr: 'controlTsMs',
      guardValue: t.ts,
      set: { controlTsMs: t.ts, mode: t.mode, outputs: t.outputs, faults: t.faults, lastSeenAt },
    },
  ];
}

/** LATEST patches for a state snapshot: state group + control group. */
export function latestPatchesFromState(s: State, ingestedAtMs: number): LatestPatch[] {
  const lastSeenAt = epochMsToIso(ingestedAtMs);
  return [
    {
      guardAttr: 'stateTsMs',
      guardValue: s.ts,
      set: {
        gatewayId: s.gatewayId,
        stateTsMs: s.ts,
        fw: s.fw,
        proto: s.proto,
        caps: s.caps,
        rules: s.rules,
        reportIntervalS: s.reportIntervalS,
        cmdSeqReported: s.cmdSeq,
        lastSeenAt,
      },
    },
    {
      guardAttr: 'controlTsMs',
      guardValue: s.ts,
      set: { controlTsMs: s.ts, mode: s.mode, outputs: s.outputs, faults: s.faults, lastSeenAt },
    },
  ];
}

/**
 * Maps an ack to (a) the CMD# update — applied only while the record is still `pending`
 * and `seq` matches (condition `#status = :pending AND seq = :seq`) — and (b) for node
 * acks, a LATEST control-group patch with the device-reported state.
 */
export function patchesFromAck(
  ack: CommandAck,
  ingestedAtMs: number,
): { command: Pick<CommandItem, 'status' | 'ackedAt' | 'origin'> & Partial<CommandItem>; latest: LatestPatch | null } {
  const command = {
    status: ack.result,
    ackedAt: epochMsToIso(ack.ts),
    origin: ack.origin,
    ...(ack.reason === undefined ? {} : { reason: ack.reason }),
    ...(ack.origin === 'node' ? { reportedState: ack.reportedState } : {}),
  };
  if (ack.origin !== 'node') return { command, latest: null };
  const { mode, outputs, faults, rules } = ack.reportedState;
  return {
    command,
    latest: {
      guardAttr: 'controlTsMs',
      guardValue: ack.ts,
      set: { controlTsMs: ack.ts, mode, outputs, faults, rules, lastSeenAt: epochMsToIso(ingestedAtMs) },
    },
  };
}

/* ------------------------- gateway connectivity (ADR-0010) ------------------------- */

/** Detail attributes a gateway status message may set. */
export type GatewayDetail = Pick<GatewayStatusItem, 'fw' | 'buffered' | 'nodes'>;

/**
 * One gateway STATUS update: an optional online-group write and an optional detail-group
 * write, each guarded by its own timestamp (see {@link GatewayStatusItem}).
 */
export interface GatewayStatusPatch {
  gatewayId: string;
  online: { value: boolean; tsMs: number; source: GatewayPresenceSource; reason?: string } | null;
  detail: { tsMs: number; set: GatewayDetail } | null;
  /** Ingest time (epoch ms). */
  ingestedAtMs: number;
}

/**
 * Maps a gateway `status` message (or its MQTT Last Will) to a STATUS patch.
 * `authoritative` says whether status messages are the online/offline source of truth:
 * true locally (Mosquitto has no lifecycle events), false in AWS, where only IoT Core
 * presence events may change `online` (Zero Trust: a gateway's claim about itself is
 * detail, not truth). The Last Will carries no `ts`; the broker publishes it at
 * disconnect, so the ingest time stands in.
 */
export function gatewayPatchFromStatus(
  s: GatewayStatus,
  ingestedAtMs: number,
  authoritative: boolean,
): GatewayStatusPatch {
  const tsMs = s.ts ?? ingestedAtMs;
  const set: GatewayDetail = {
    ...(s.fw === undefined ? {} : { fw: s.fw }),
    ...(s.buffered === undefined ? {} : { buffered: s.buffered }),
    ...(s.nodes === undefined ? {} : { nodes: s.nodes }),
  };
  return {
    gatewayId: s.gatewayId,
    online: authoritative ? { value: s.online, tsMs, source: 'status' } : null,
    detail: Object.keys(set).length > 0 ? { tsMs, set } : null,
    ingestedAtMs,
  };
}

/**
 * Maps an AWS IoT Core lifecycle event to a STATUS patch, or `null` when it must not
 * change connectivity: a `DUPLICATE_CLIENTID` disconnect is the gateway's OLD session
 * being replaced by its own reconnect, and may arrive after the new session's `connected`.
 */
export function gatewayPatchFromPresence(e: PresenceEvent, ingestedAtMs: number): GatewayStatusPatch | null {
  if (e.eventType === 'disconnected' && e.disconnectReason === 'DUPLICATE_CLIENTID') return null;
  return {
    gatewayId: e.clientId,
    online: {
      value: e.eventType === 'connected',
      tsMs: e.timestamp,
      source: 'presence',
      ...(e.disconnectReason === undefined ? {} : { reason: e.disconnectReason }),
    },
    detail: null,
    ingestedAtMs,
  };
}

/** What a STATUS patch did. `transition` = the online value changed (or was first set). */
export interface GatewayPatchResult {
  item: GatewayStatusItem;
  onlineApplied: boolean;
  detailApplied: boolean;
  transition: boolean;
}

/**
 * In-memory equivalent of the conditional updates an adapter performs for a
 * {@link GatewayStatusPatch} (memory store, simulator mock API, tests). A repeated
 * `online` value still advances `onlineTsMs`, so an older opposite event delivered late
 * can never flip the state back. Does not mutate `current`.
 */
export function applyGatewayStatusPatch(
  current: GatewayStatusItem | undefined,
  patch: GatewayStatusPatch,
): GatewayPatchResult {
  const lastSeenAt = epochMsToIso(patch.ingestedAtMs);
  let item: GatewayStatusItem = current ?? {
    ...keys.gatewayStatus(patch.gatewayId),
    sk: 'STATUS',
    gatewayId: patch.gatewayId,
    lastSeenAt,
  };
  let onlineApplied = false;
  let detailApplied = false;
  let transition = false;
  if (patch.online && shouldReplace(item.onlineTsMs, patch.online.tsMs)) {
    transition = item.online !== patch.online.value;
    const since = transition || item.since === undefined ? epochMsToIso(patch.online.tsMs) : item.since;
    item = {
      ...item,
      online: patch.online.value,
      since,
      onlineTsMs: patch.online.tsMs,
      onlineSource: patch.online.source,
      lastSeenAt,
    };
    onlineApplied = true;
  }
  if (patch.detail && shouldReplace(item.detailTsMs, patch.detail.tsMs)) {
    item = { ...item, ...patch.detail.set, detailTsMs: patch.detail.tsMs, lastSeenAt };
    detailApplied = true;
  }
  return { item, onlineApplied, detailApplied, transition };
}

/**
 * The EV# history item for the online part of a patch (null if it has none). Written only
 * when the STATUS update reported a transition; `buffered` comes from the same status
 * message, which is how the outage's recovered backlog is recorded at reconnect.
 */
export function gatewayEventItem(patch: GatewayStatusPatch): GatewayEventItem | null {
  if (patch.online === null) return null;
  const { value, tsMs, source, reason } = patch.online;
  const buffered = patch.detail?.set.buffered;
  return {
    ...keys.gatewayEvent(patch.gatewayId, tsMs),
    gatewayId: patch.gatewayId,
    online: value,
    ts: epochMsToIso(tsMs),
    source,
    ...(buffered === undefined ? {} : { buffered }),
    ...(reason === undefined ? {} : { reason }),
    ingestedAt: epochMsToIso(patch.ingestedAtMs),
    ttl: ttlAfterDays(tsMs, GATEWAY_EVENT_TTL_DAYS),
  };
}
