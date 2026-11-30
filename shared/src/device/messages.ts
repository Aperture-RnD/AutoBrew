/**
 * Device -> cloud MQTT messages (published by the gateway on behalf of a node).
 *
 * Every message names both `gatewayId` and `nodeId`; ingest rejects a message whose body
 * IDs differ from the topic IDs (the topic is what the IoT policy authenticated).
 * Timestamps are epoch milliseconds (UTC):
 *  - `ts`   = when the node sampled the reading (gateway rx time - node-reported sample age)
 *  - `rxTs` = when the gateway received it over BLE (the requirement's "time it was received")
 */
import { z } from 'zod';
import { EpochMs, U32, WireVersion } from '../common.js';
import { CorrelationId, GatewayId, NodeId } from '../ids.js';
import { CommandSeq } from './command.js';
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
} from './model.js';

/** Max gap allowed between sampling and gateway receipt (on-air `sample_age_ms` is u16). */
export const MAX_SAMPLE_AGE_MS = 65_535;
/** Max readings per backfill message (bounds payload to well under IoT Core's 128 KB). */
export const MAX_BACKFILL_READINGS = 50;

/** Fields shared by a live reading and each backfilled reading. */
const readingShape = {
  /** Node frame counter (u32, wraps; resets on reboot). Diagnostic + duplicate detection. */
  seq: U32,
  ts: EpochMs,
  rxTs: EpochMs,
  mode: Mode,
  channels: ChannelList,
  outputs: OutputList,
  faults: FaultList,
};

/** `ts <= rxTs <= ts + MAX_SAMPLE_AGE_MS`. */
function checkReadingTimes(r: { ts: number; rxTs: number }, ctx: z.RefinementCtx, path: (string | number)[] = []): void {
  if (r.rxTs < r.ts || r.rxTs - r.ts > MAX_SAMPLE_AGE_MS) {
    ctx.addIssue({ code: 'custom', path: [...path, 'rxTs'], message: 'rxTs must be within 0..65535 ms after ts' });
  }
}

/** One reading inside a backfill batch. */
export const Reading = z.strictObject(readingShape).superRefine((r, ctx) => {
  checkReadingTimes(r, ctx);
});
export type Reading = z.infer<typeof Reading>;

/** Live telemetry — topic `.../telemetry`, QoS 1, every `reportIntervalS`. */
export const Telemetry = z
  .strictObject({
    v: WireVersion,
    gatewayId: GatewayId,
    nodeId: NodeId,
    ...readingShape,
  })
  .superRefine((t, ctx) => {
    checkReadingTimes(t, ctx);
  });
export type Telemetry = z.infer<typeof Telemetry>;

/**
 * Full node state snapshot — topic `.../state`, published on (re)connect, on any
 * control-state change, and on `requestState`. Carries capabilities so the UI can render
 * whatever channels/outputs a node has (sensor-agnostic).
 */
export const State = z
  .strictObject({
    v: WireVersion,
    gatewayId: GatewayId,
    nodeId: NodeId,
    ts: EpochMs,
    fw: FirmwareVersion,
    /** BLE protocol version the node speaks (AB_PROTO_VERSION). */
    proto: z.int().min(1).max(255),
    caps: Capabilities,
    mode: Mode,
    outputs: OutputList,
    rules: RuleList,
    faults: FaultList,
    reportIntervalS: ReportIntervalS,
    /** Last accepted command seq (0 = none). Lets the cloud resync its counter. */
    cmdSeq: U32,
  })
  .superRefine((s, ctx) => {
    // Everything the node reports must refer to something it says it has.
    const outIds = new Map(s.caps.outputs.map((o) => [o.id, o.kind]));
    const chIds = new Set(s.caps.channels.map((c) => c.ch));
    s.outputs.forEach((o, i) => {
      if (outIds.get(o.id) !== o.kind) {
        ctx.addIssue({ code: 'custom', path: ['outputs', i], message: 'output not in caps (id/kind)' });
      }
    });
    s.rules.forEach((r, i) => {
      if (!outIds.has(r.output) || !chIds.has(r.ch)) {
        ctx.addIssue({ code: 'custom', path: ['rules', i], message: 'rule references unknown output/channel' });
      }
    });
  });
export type State = z.infer<typeof State>;

/**
 * Offline-recovery batch — topic `.../backfill`. The gateway buffered these readings in
 * flash while the cloud link was down and publishes them oldest-first after reconnect,
 * deleting them locally only after PUBACK. Readings keep their ORIGINAL `ts`/`rxTs`.
 * Ingest stores each as a `TS#` history item with `src=backfill` and never lets them
 * overwrite a newer `LATEST`.
 */
export const Backfill = z
  .strictObject({
    v: WireVersion,
    gatewayId: GatewayId,
    nodeId: NodeId,
    /** Idempotency key for the batch (republished batches reuse it). */
    batchId: CorrelationId,
    /** Readings the gateway had to drop (ring buffer full) since the previous batch. */
    dropped: U32,
    readings: z.array(Reading).min(1).max(MAX_BACKFILL_READINGS),
  })
  .superRefine((b, ctx) => {
    // Duplicate timestamps would collide on the TS#<iso> sort key.
    if (new Set(b.readings.map((r) => r.ts)).size !== b.readings.length) {
      ctx.addIssue({ code: 'custom', path: ['readings'], message: 'duplicate reading ts in batch' });
    }
  });
export type Backfill = z.infer<typeof Backfill>;

/**
 * Why a command was not applied. Codes mirror `AB_REASON_*`. Append-only; code 7
 * (`safety_interlock`) was retired by ADR-0007 (no actuators) and must not be reused.
 *  node-originated:    invalid, unsupported, out_of_range, replay, expired, wrong_mode,
 *                      wrong_target, busy, internal
 *  gateway-originated: invalid, expired, node_unreachable, busy, pairing_failed, internal
 */
export const REJECT_REASONS = {
  invalid: 1,
  unsupported: 2,
  out_of_range: 3,
  replay: 4,
  expired: 5,
  wrong_mode: 6,
  wrong_target: 8,
  busy: 9,
  node_unreachable: 10,
  internal: 11,
  pairing_failed: 12,
} as const;
/** Reject-reason codes retired by ADR-0007 (never reuse). */
export const RETIRED_REJECT_REASON_CODES = [7] as const;
/** Reasons a GATEWAY may give in its own acks. */
export const GATEWAY_REJECT_REASONS = ['invalid', 'expired', 'node_unreachable', 'busy', 'pairing_failed', 'internal'] as const;

/**
 * Largest MQTT payload any AutoBrew message may have (bytes, UTF-8). A full 50-reading
 * backfill batch is roughly 30 KiB; anything bigger is hostile or buggy and is dropped
 * before JSON parsing (broker `max_packet_size` and ingest both enforce it).
 */
export const MAX_WIRE_PAYLOAD_BYTES = 65_536;
export type RejectReason = keyof typeof REJECT_REASONS;
export const REJECT_REASON_NAMES = Object.keys(REJECT_REASONS) as [RejectReason, ...RejectReason[]];
export const RejectReasonSchema = z.enum(REJECT_REASON_NAMES);

const ackBase = {
  v: WireVersion,
  gatewayId: GatewayId,
  nodeId: NodeId,
  cmdId: CorrelationId,
  seq: CommandSeq,
  ts: EpochMs,
};

/**
 * Ack produced by the NODE. Always carries the node's resulting reported control state,
 * whether the command was applied or rejected, so the UI shows what the device is
 * actually doing (CLAUDE.md §1.3: never assume a command worked).
 */
export const NodeCommandAck = z
  .strictObject({
    ...ackBase,
    origin: z.literal('node'),
    result: z.enum(['applied', 'rejected']),
    reason: RejectReasonSchema.optional(),
    reportedState: ReportedControlState,
  })
  .superRefine((a, ctx) => {
    if ((a.result === 'rejected') !== (a.reason !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: 'reason required iff result is rejected' });
    }
  });

/**
 * Ack produced by the GATEWAY. Two cases:
 *  - a node command never reached the node (expired, node not connected, failed
 *    validation): `rejected` with a gateway reason;
 *  - a GATEWAY-EXECUTED command (`startPairing`): `applied` (bonded / already bonded) or
 *    `rejected` (`pairing_failed`, `node_unreachable`, `busy`, `expired`, ...).
 * Has no reportedState: the gateway cannot speak for the node; the UI keeps showing the
 * last device-reported state from LATEST. A gateway ack claiming `applied` for a NODE
 * command is a protocol violation; ingest checks it against the stored command type
 * (`isGatewayCommand`), which a schema alone cannot know.
 */
export const GatewayCommandAck = z
  .strictObject({
    ...ackBase,
    origin: z.literal('gateway'),
    result: z.enum(['applied', 'rejected']),
    reason: z.enum(GATEWAY_REJECT_REASONS).optional(),
  })
  .superRefine((a, ctx) => {
    if ((a.result === 'rejected') !== (a.reason !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: 'reason required iff result is rejected' });
    }
  });

/** Command ack — topic `.../cmd/ack`. Discriminated on `origin`. */
export const CommandAck = z.discriminatedUnion('origin', [NodeCommandAck, GatewayCommandAck]);
export type CommandAck = z.infer<typeof CommandAck>;

/**
 * Gateway presence — topic `autobrew/v1/gw/{gatewayId}/status` (retained). Published
 * `online` after connect and registered as the MQTT Last Will with `online: false`.
 * (Gateway-scoped addition to the node-scoped topic set; see docs/architecture.md.)
 */
export const GatewayStatus = z.strictObject({
  v: WireVersion,
  gatewayId: GatewayId,
  online: z.boolean(),
  ts: EpochMs.optional(),
  fw: FirmwareVersion.optional(),
  /** Readings currently held in the offline buffer. */
  buffered: U32.optional(),
  /** Node IDs currently connected over BLE. */
  nodes: z.array(NodeId).max(8).optional(),
});
export type GatewayStatus = z.infer<typeof GatewayStatus>;

/**
 * AWS IoT Core lifecycle (presence) event — topic `$aws/events/presence/{connected|disconnected}/{clientId}`,
 * published by IoT Core itself, so it is the online/offline SOURCE OF TRUTH in AWS
 * (ADR-0010 §3). The presence IoT Rule selects exactly these fields; everything else in
 * AWS's event (IP address, principal, session ID) is deliberately not forwarded.
 * `clientId` must be a gateway ID (the policy forces clientId = Thing name). Not a
 * gateway wire message: it has no local equivalent (Mosquitto uses the Last Will).
 */
export const PresenceEvent = z.strictObject({
  clientId: GatewayId,
  timestamp: EpochMs,
  eventType: z.enum(['connected', 'disconnected']),
  /** Per-client monotonic session version (diagnostic only; ordering uses `timestamp`). */
  versionNumber: z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  /** Disconnect reason, e.g. `CLIENT_INITIATED_DISCONNECT`, `CONNECTION_LOST`, `DUPLICATE_CLIENTID`. */
  disconnectReason: z.string().regex(/^[A-Z_]{1,64}$/).optional(),
});
export type PresenceEvent = z.infer<typeof PresenceEvent>;
