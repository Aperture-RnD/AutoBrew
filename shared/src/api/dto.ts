/**
 * REST API request/response DTOs (docs/api/openapi.yaml is generated from these).
 * API timestamps are ISO-8601 UTC strings with millisecond precision.
 */
import { z } from 'zod';
import { IsoTimestamp, U32, label } from '../common.js';
import { ClaimCode, CorrelationId, GatewayId, NodeId } from '../ids.js';
import {
  COMMAND_TTL_MAX_S,
  COMMAND_TTL_MIN_S,
  CommandParams,
  CommandTypeSchema,
  RedactedCommandParams,
} from '../device/command.js';
import { RejectReasonSchema } from '../device/messages.js';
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
} from '../device/model.js';
import { HistorySource } from '../storage.js';
import { DISPLAY_NAME_MAX, HiddenChannels, NodeSettings } from './settings.js';

/** Max nodes a single account may claim (bounds list responses and batch reads). */
export const MAX_NODES_PER_USER = 50;
/** Max history page size. */
export const HISTORY_LIMIT_MAX = 1000;
export const HISTORY_LIMIT_DEFAULT = 500;
/** Max time span of one history query. */
export const HISTORY_MAX_RANGE_MS = 31 * 86_400_000;

/**
 * Connectivity derived by the API from `lastSeenAt` and the node's report interval:
 * `online` (seen within 3 intervals), `stale` (within 10 min beyond that), `offline`,
 * or `never` (claimed but no data yet). The dashboard shows a stale indicator.
 */
export const Connectivity = z.enum(['online', 'stale', 'offline', 'never']);

/** Latest reading as shown on the dashboard (device-reported). */
export const LatestReading = z.strictObject({
  ts: IsoTimestamp,
  rxTs: IsoTimestamp,
  seq: U32,
  channels: ChannelList,
});

/** Device-reported control state with its timestamp. */
export const ControlSnapshot = z.strictObject({
  ts: IsoTimestamp,
  mode: Mode,
  outputs: OutputList,
  faults: FaultList,
});

/** Device-reported configuration (from the last `state` message). */
export const DeviceStateSnapshot = z.strictObject({
  ts: IsoTimestamp,
  fw: FirmwareVersion,
  proto: z.int().min(1).max(255),
  caps: Capabilities,
  rules: RuleList,
  reportIntervalS: ReportIntervalS,
});

/** One card on the dashboard. */
export const NodeSummary = z.strictObject({
  nodeId: NodeId,
  displayName: label(DISPLAY_NAME_MAX),
  gatewayId: GatewayId.nullable(),
  connectivity: Connectivity,
  lastSeenAt: IsoTimestamp.nullable(),
  latest: LatestReading.nullable(),
  control: ControlSnapshot.nullable(),
  /** Owner-hidden channels (settings.hiddenChannels); optional for older API responses. */
  hiddenChannels: HiddenChannels.optional(),
});
export type NodeSummary = z.infer<typeof NodeSummary>;

export const NodeList = z.strictObject({
  items: z.array(NodeSummary).max(MAX_NODES_PER_USER),
});

/**
 * Connectivity of the gateway the node is BOUND to (ADR-0010), so the UI can tell
 * "gateway offline" from "node offline" or "sensor fault". Deliberately minimal: gateways
 * are shared infrastructure, so firmware and the IDs of other nodes on it are never
 * exposed. `online` is the cloud's view (IoT Core lifecycle events in AWS). `since` is the
 * time of the last online/offline transition. `buffered` is the number of readings the
 * gateway last said it holds in its offline buffer (null if it never said).
 */
export const GatewaySummary = z.strictObject({
  online: z.boolean(),
  since: IsoTimestamp,
  buffered: U32.nullable(),
});
export type GatewaySummary = z.infer<typeof GatewaySummary>;

/** Node detail page. */
export const NodeDetail = z.strictObject({
  ...NodeSummary.shape,
  claimedAt: IsoTimestamp,
  device: DeviceStateSnapshot.nullable(),
  settings: NodeSettings,
  /** Bound gateway's connectivity; null until the cloud has heard of that gateway. */
  gateway: GatewaySummary.nullable(),
});
export type NodeDetail = z.infer<typeof NodeDetail>;

/** POST /nodes/claim body. Clients normalize the code with `normalizeClaimCode` first. */
export const ClaimNodeRequest = z.strictObject({
  nodeId: NodeId,
  claimCode: ClaimCode,
  displayName: label(DISPLAY_NAME_MAX).optional(),
});
export type ClaimNodeRequest = z.infer<typeof ClaimNodeRequest>;

/** GET /nodes/{nodeId}/history query (strings, as received from API Gateway). */
export const HistoryQuery = z
  .strictObject({
    from: IsoTimestamp,
    to: IsoTimestamp,
    limit: z
      .string()
      .regex(/^[1-9]\d{0,3}$/)
      .refine((s) => Number(s) <= HISTORY_LIMIT_MAX, `limit must be <= ${String(HISTORY_LIMIT_MAX)}`)
      .optional(),
    cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional(),
    src: z.enum(['live', 'backfill', 'all']).optional(),
  })
  .superRefine((q, ctx) => {
    const span = Date.parse(q.to) - Date.parse(q.from);
    if (span <= 0) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must be after from' });
    if (span > HISTORY_MAX_RANGE_MS) ctx.addIssue({ code: 'custom', path: ['to'], message: 'range must be <= 31 days' });
  });
export type HistoryQuery = z.infer<typeof HistoryQuery>;

/** One history point; `src: backfill` points are drawn distinctly in the chart. */
export const HistoryPoint = z.strictObject({
  ts: IsoTimestamp,
  rxTs: IsoTimestamp,
  src: HistorySource,
  seq: U32,
  mode: Mode,
  channels: ChannelList,
  outputs: OutputList,
  faults: FaultList,
});

export const HistoryPage = z.strictObject({
  nodeId: NodeId,
  items: z.array(HistoryPoint).max(HISTORY_LIMIT_MAX),
  /** Opaque, server-signed continuation token; `null` when there are no more items. */
  nextCursor: z.string().max(512).nullable(),
});

/**
 * POST /nodes/{nodeId}/commands body: one allowlisted command variant plus an optional
 * TTL. The server assigns cmdId/seq/expiresAt; clients cannot. For `startPairing` the
 * server extends the TTL to cover the pairing window (`commandTtlS`) and never stores,
 * logs or echoes the passkey (`redactCommandParams`).
 */
export const CommandRequest = z.strictObject({
  command: CommandParams,
  /** Seconds until the command expires; default COMMAND_TTL_DEFAULT_S (30 s). */
  ttlS: z.int().min(COMMAND_TTL_MIN_S).max(COMMAND_TTL_MAX_S).optional(),
});
export type CommandRequest = z.infer<typeof CommandRequest>;

/**
 * Command status. `pending` until an ack arrives; `timeout` once `expiresAt` + a short
 * grace (`COMMAND_ACK_GRACE_MS`) has passed without an ack. `reportedState` is the DEVICE's
 * report from the ack (null for gateway acks, e.g. `startPairing`). `command` is redacted:
 * a `startPairing` command never includes its passkey.
 */
export const CommandStatus = z.strictObject({
  cmdId: CorrelationId,
  nodeId: NodeId,
  type: CommandTypeSchema,
  command: RedactedCommandParams,
  status: z.enum(['pending', 'applied', 'rejected', 'timeout']),
  reason: RejectReasonSchema.nullable(),
  origin: z.enum(['node', 'gateway']).nullable(),
  createdAt: IsoTimestamp,
  expiresAt: IsoTimestamp,
  ackedAt: IsoTimestamp.nullable(),
  reportedState: ReportedControlState.nullable(),
});
export type CommandStatus = z.infer<typeof CommandStatus>;

export const CommandList = z.strictObject({
  items: z.array(CommandStatus).max(50),
});

/* ------------------------------------ assistant ------------------------------------ */

/** Max length of one question (characters). */
export const ASSISTANT_MESSAGE_MAX = 1000;
/** Max length of one answer (characters); the API truncates longer model output. */
export const ASSISTANT_ANSWER_MAX = 4000;
/** Max nodes one question may be scoped to (bounds retrieval and prompt size). */
export const ASSISTANT_SCOPE_MAX = 10;
/** Max cited values per node in one answer. */
export const ASSISTANT_CITED_VALUES_MAX = 16;

/**
 * Parts of the retrieved device data an answer can cite. The model names these; the API
 * then fills in the VALUES itself from the data it retrieved, so a cited value is always
 * what is stored, never text the model produced.
 */
export const AssistantField = z.enum([
  'latest',
  'history24h',
  'connectivity',
  'gateway',
  'mode',
  'outputs',
  'faults',
  'rules',
]);
export type AssistantField = z.infer<typeof AssistantField>;

/**
 * The question text: 1..1000 characters, at least one non-space, no control or format
 * characters except line breaks and tabs.
 */
export const AssistantMessage = z
  .string()
  .min(1)
  .max(ASSISTANT_MESSAGE_MAX)
  .regex(/^(?:[^\p{Cc}\p{Cf}]|[\n\r\t])+$/u, 'must not contain control or format characters')
  .regex(/\S/u, 'must not be blank');

/** POST /assistant/chat body. Read-only: the assistant can never change device state. */
export const AssistantRequest = z.strictObject({
  message: AssistantMessage,
  /**
   * Restrict the question to these nodes (each must be owned by the caller, else 404).
   * Default: all of the caller's nodes (the most recently seen {@link ASSISTANT_SCOPE_MAX}).
   */
  nodeIds: z
    .array(NodeId)
    .min(1)
    .max(ASSISTANT_SCOPE_MAX)
    .refine((a) => new Set(a).size === a.length, 'nodeIds must be unique')
    .optional(),
});
export type AssistantRequest = z.infer<typeof AssistantRequest>;

/** One value the answer relied on, rendered by the API from stored data (display text). */
export const AssistantCitedValue = z.strictObject({
  /** What the value is, e.g. `Wort temp (temperature)` or `Gateway`. */
  name: z.string().min(1).max(96),
  /** The value with its unit, e.g. `19.52 degC` or `online since 2026-11-30T10:00:00.000Z`. */
  value: z.string().min(1).max(160),
});
export type AssistantCitedValue = z.infer<typeof AssistantCitedValue>;

/** Which retrieved device data the answer relied on (shown under the answer). */
export const AssistantCitation = z.strictObject({
  nodeId: NodeId,
  displayName: label(DISPLAY_NAME_MAX),
  /** Time of the newest data cited for this node (latest reading or last-seen time). */
  ts: IsoTimestamp,
  /** Parts of the data the model said it used. */
  fields: z.array(AssistantField).max(AssistantField.options.length),
  /** The stored values behind those fields. */
  values: z.array(AssistantCitedValue).max(ASSISTANT_CITED_VALUES_MAX),
});
export type AssistantCitation = z.infer<typeof AssistantCitation>;

export const AssistantResponse = z.strictObject({
  /** Plain text. UIs render it escaped, never as HTML/Markdown-with-HTML. */
  answer: z.string().min(1).max(ASSISTANT_ANSWER_MAX),
  /**
   * False when the data does not support an answer (the answer then says so). This is the
   * "the data doesn't support that" path required for the assistant.
   */
  dataSufficient: z.boolean(),
  /** Devices and stored values the answer used; only ever nodes the caller owns. */
  citations: z.array(AssistantCitation).max(ASSISTANT_SCOPE_MAX),
  /** Configured model identifier (documented requirement: name the LLM used). */
  model: z.string().min(1).max(128),
});
export type AssistantResponse = z.infer<typeof AssistantResponse>;

/* -------------------------------------- misc -------------------------------------- */

export const HealthResponse = z.strictObject({
  status: z.literal('ok'),
  version: z.string().max(64),
});
