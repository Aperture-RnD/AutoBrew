// SPDX-License-Identifier: UNLICENSED
/**
 * Ingest core — the logic behind the IoT Rule → ingest Lambda (AWS) and the local
 * rule-bridge. Hexagonal: this module is transport- and SDK-free. It takes one MQTT
 * message, validates it, and drives an {@link IngestStore} port; adapters supply
 * DynamoDB (adapters/aws/dynamo-ingest-store.ts, used against AWS and DynamoDB Local) or
 * an in-memory model (adapters/memory/memory-ingest-store.ts, tests).
 *
 * The AWS ingest Lambda (handlers/ingest.ts), the presence Lambda (handlers/presence.ts)
 * and the local rule-bridge all import THIS module, so device traffic is validated and
 * stored by one implementation everywhere. It depends on nothing but @autobrew/shared.
 *
 * Gateway connectivity (ADR-0010): `status` messages update GW#<id>/STATUS. Who decides
 * online/offline is a deployment option ({@link IngestOptions.gatewayPresence}):
 * `status` locally (status + Last Will; Mosquitto has no lifecycle events), `lifecycle`
 * in AWS, where only IoT Core presence events ({@link ingestPresence}) may change it.
 *
 * Processing (docs/architecture.md §5), in the same order as the simulator's reference
 * `checkIngest`. Every step can reject; a rejected message causes NO writes at all and
 * goes to the dead-letter queue:
 *   1. size cap (MAX_WIRE_PAYLOAD_BYTES) — before any parsing work
 *   2. strict UTF-8 → JSON
 *   3. parseTopic(): must be an exact contract topic with valid IDs and an uplink kind
 *   4. zod schema for that topic kind (unknown fields rejected)
 *   5. body gatewayId/nodeId must equal the topic's (the topic is what mTLS + ACL
 *      authenticated; the body is just data)
 *   6. binding: NODE#<nodeId>/META must exist and name this gateway (a compromised
 *      gateway can't speak for nodes bound elsewhere)
 *   7. map with the pure functions in shared/src/storage.ts and write with the guards
 *      from §6 (idempotent TS# puts; timestamp-guarded LATEST groups; backfill never
 *      touches LATEST; acks only resolve a still-pending command with the same seq)
 */
import {
  Backfill,
  CommandAck,
  GatewayStatus,
  GATEWAY_COMMAND_TYPES,
  MAX_WIRE_PAYLOAD_BYTES,
  PresenceEvent,
  State,
  Telemetry,
  gatewayEventItem,
  gatewayPatchFromPresence,
  gatewayPatchFromStatus,
  historyItemFromReading,
  latestPatchesFromState,
  latestPatchesFromTelemetry,
  parseTopic,
  patchesFromAck,
  type CommandItem,
  type CommandType,
  type GatewayEventItem,
  type GatewayStatusPatch,
  type HistoryItem,
  type LatestPatch,
} from "@autobrew/shared";

/** Wire payload cap from the shared contract (the broker enforces it too). */
export const MAX_PAYLOAD_BYTES = MAX_WIRE_PAYLOAD_BYTES;

/**
 * Why a message was dead-lettered. Stable strings: tests, metrics and docs use them. The
 * first seven are the simulator's `RejectionReason` vocabulary (minus `acl_denied`, which
 * the broker enforces before ingest ever sees a message).
 */
export const DLQ_REASONS = [
  "oversize", // > MAX_PAYLOAD_BYTES
  "not_json", // not valid UTF-8, or not parseable JSON
  "bad_topic", // not exactly a contract uplink topic (a `cmd` topic counts), or invalid IDs
  "schema", // fails the zod schema for the topic kind
  "id_mismatch", // body gatewayId/nodeId differ from the topic
  "unknown_node", // no NODE#<nodeId>/META (never provisioned)
  "wrong_gateway", // node is bound to a different gateway (possible spoofing)
  "unknown_command", // ack for a command that doesn't exist for this node
  "ack_conflict", // ack disagrees with the stored command (seq/result) — not a redelivery
  // A gateway ack claiming `applied` for a NODE command: only the node can report that it
  // applied something (with its reportedState); a gateway may only apply its own
  // gateway-executed commands (`isGatewayCommand`). Same name as the simulator mock API.
  "gateway_applied_node_command",
  "store_error", // the store kept failing after retries (transient fault)
] as const;
export type DlqReason = (typeof DLQ_REASONS)[number];

/** Command fields an ack may set (from shared `patchesFromAck`). */
export type CommandAckUpdate = ReturnType<typeof patchesFromAck>["command"];

/** Result of trying to resolve a command with an ack. */
export type AckApplyResult =
  | "applied" // pending → applied/rejected
  | "duplicate" // already resolved with the same seq + result (QoS 1 redelivery)
  | "conflict" // exists but not pending with this seq/result
  | "type_mismatch" // exists, but its type is not one the ack may resolve (see allowedTypes)
  | "unknown"; // no such command for this node

/** Result of one GW#<id>/STATUS update (see shared `applyGatewayStatusPatch`). */
export interface GatewayStatusWrite {
  onlineApplied: boolean;
  detailApplied: boolean;
  /** The stored `online` value changed (or was set for the first time). */
  transition: boolean;
}

/**
 * Storage port. Each method is ONE conditional write (or read) whose condition is
 * documented in docs/architecture.md §6; adapters must implement exactly those.
 */
export interface IngestStore {
  /** NODE#<nodeId>/META binding, or null if the node was never provisioned. */
  getBinding(nodeId: string): Promise<{ gatewayId: string } | null>;
  /** Put a TS# item with `attribute_not_exists(sk)`. Duplicate = same key already stored. */
  putHistory(item: HistoryItem): Promise<"written" | "duplicate">;
  /**
   * Update one LATEST attribute group with `attribute_not_exists(g) OR g < :v`.
   * `nodeId`/`gatewayId` are always set from the verified identity.
   */
  patchLatest(
    ids: { nodeId: string; gatewayId: string },
    patch: LatestPatch,
  ): Promise<"applied" | "stale">;
  /** META.cmdSeq = max(cmdSeq, reported) — lets the cloud resync after a node reflash. */
  raiseCmdSeq(nodeId: string, reportedSeq: number): Promise<void>;
  /**
   * Resolve CMD#<cmdId> with `#status = pending AND seq = :seq` and, when `allowedTypes`
   * is given, `#type IN (:allowedTypes)` (a failed type check returns `type_mismatch`).
   */
  ackCommand(
    nodeId: string,
    cmdId: string,
    seq: number,
    update: CommandAckUpdate,
    allowedTypes?: readonly CommandType[],
  ): Promise<AckApplyResult>;
  /**
   * Apply a GW#<id>/STATUS patch: online group under `onlineTsMs < :ts` (reporting whether
   * `online` changed), detail group under `detailTsMs < :ts`.
   */
  patchGatewayStatus(patch: GatewayStatusPatch): Promise<GatewayStatusWrite>;
  /** Put a GW#<id>/EV#<iso> item with `attribute_not_exists(sk)`. */
  putGatewayEvent(item: GatewayEventItem): Promise<"written" | "duplicate">;
}

/** Deployment options for {@link ingestMessage}. */
export interface IngestOptions {
  /**
   * Online/offline source of truth (ADR-0010 §3): `status` = the gateway's status messages
   * and MQTT Last Will (local stack, the default); `lifecycle` = AWS IoT Core presence
   * events only, status messages then add detail (fw, buffered, nodes) but never `online`.
   */
  gatewayPresence?: "status" | "lifecycle";
}

/** One MQTT message as delivered by the broker / IoT Rule. */
export interface InboundMessage {
  topic: string;
  payload: Uint8Array;
  /** Broker/bridge receive time (epoch ms) = `ingestedAt` (IoT SQL `timestamp()`). */
  receivedAtMs: number;
}

/** Counters describing what a stored message changed. */
export interface WriteSummary {
  historyWritten: number;
  historyDuplicate: number;
  latestApplied: number;
  latestStale: number;
  command?: AckApplyResult;
  /** Gateway STATUS/EV# writes (status messages and presence events only). */
  gateway?: GatewayStatusWrite & { event: "written" | "duplicate" | "none" };
}

/** Outcome of {@link ingestMessage} / {@link ingestPresence}. `nodeId` is absent for gateway-scoped kinds. */
export type IngestOutcome =
  | { result: "stored"; kind: string; gatewayId: string; nodeId?: string; writes: WriteSummary }
  /** Valid and bound, but nothing changed: QoS 1 redelivery or older than what is stored. */
  | { result: "noop"; kind: string; gatewayId: string; nodeId?: string; writes: WriteSummary }
  | {
      result: "rejected";
      reason: DlqReason;
      detail: string[];
      gatewayId?: string;
      nodeId?: string;
      kind?: string;
    };

/** Max zod issues reported per rejection (bounded DLQ entries). */
const MAX_DETAIL = 10;

/** Formats zod issues as short `path: message` strings (bounded count and length). */
export function summarizeIssues(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): string[] {
  return error.issues
    .slice(0, MAX_DETAIL)
    .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`.slice(0, 200));
}

/** Builds a rejection outcome. */
const reject = (
  reason: DlqReason,
  detail: string[] = [],
  ctx: { gatewayId?: string; nodeId?: string; kind?: string } = {},
): IngestOutcome => ({ result: "rejected", reason, detail, ...ctx });

/** Strict UTF-8 + JSON decode. */
function decodeJson(
  payload: Uint8Array,
): { ok: true; value: unknown } | { ok: false; detail: string } {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
  } catch {
    return { ok: false, detail: "payload is not valid UTF-8" };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (err) {
    return { ok: false, detail: (err as Error).message.slice(0, 200) };
  }
}

/** Applies a list of LATEST patches, counting applied vs stale (older than stored). */
async function applyLatest(
  store: IngestStore,
  ids: { nodeId: string; gatewayId: string },
  patches: LatestPatch[],
  w: WriteSummary,
): Promise<void> {
  // Groups are independent by design (ADR-0003): a stale control group must not block a
  // newer readings group or vice versa, so there is no transaction across them.
  for (const p of patches) {
    if ((await store.patchLatest(ids, p)) === "applied") w.latestApplied++;
    else w.latestStale++;
  }
}

/**
 * Validates and stores one uplink message. Never throws for bad input (that is a
 * rejection); only store failures propagate, so the caller can retry them.
 */
export async function ingestMessage(
  msg: InboundMessage,
  store: IngestStore,
  opts: IngestOptions = {},
): Promise<IngestOutcome> {
  // 1. Bound the work an attacker can cause before we look at anything.
  if (msg.payload.byteLength > MAX_PAYLOAD_BYTES) {
    return reject("oversize", [
      `${String(msg.payload.byteLength)} bytes > ${String(MAX_PAYLOAD_BYTES)}`,
    ]);
  }
  // 2. Strict decode.
  const decoded = decodeJson(msg.payload);
  if (!decoded.ok) return reject("not_json", [decoded.detail]);

  // 3. Topic is the authenticated part (the ACL pinned it to the sender's identity).
  const t = parseTopic(msg.topic);
  if (t === null) return reject("bad_topic", [msg.topic.slice(0, 256)]);
  if (t.scope === "node" && t.kind === "cmd") {
    return reject("bad_topic", ["cmd is a downlink topic"], {
      gatewayId: t.gatewayId,
      kind: t.kind,
    });
  }
  const ctx =
    t.scope === "node"
      ? { gatewayId: t.gatewayId, nodeId: t.nodeId, kind: t.kind }
      : { gatewayId: t.gatewayId, kind: t.kind };

  // 4./5. Schema for exactly this topic kind, then body IDs == topic IDs.
  if (t.scope === "gateway") {
    const s = GatewayStatus.safeParse(decoded.value);
    if (!s.success) return reject("schema", summarizeIssues(s.error), ctx);
    if (s.data.gatewayId !== t.gatewayId)
      return reject("id_mismatch", ["body gatewayId != topic gatewayId"], ctx);
    // The topic (ACL / IoT policy) proves the sender IS this gateway, so it may only ever
    // write its own GW#<id> partition. Whether it may also decide `online` depends on the
    // deployment: in AWS a gateway's claim about itself is detail, not truth (ADR-0010).
    const authoritative = (opts.gatewayPresence ?? "status") === "status";
    const patch = gatewayPatchFromStatus(s.data, msg.receivedAtMs, authoritative);
    return storeGatewayPatch(store, patch, "status");
  }
  // `cmd` was rejected above; TS can't narrow through the combined scope check.
  const kind = t.kind as Exclude<typeof t.kind, "cmd">;
  const schema = { telemetry: Telemetry, state: State, backfill: Backfill, "cmd/ack": CommandAck }[
    kind
  ];
  const parsed = schema.safeParse(decoded.value);
  if (!parsed.success) return reject("schema", summarizeIssues(parsed.error), ctx);
  const body = parsed.data;
  if (body.gatewayId !== t.gatewayId || body.nodeId !== t.nodeId) {
    return reject("id_mismatch", ["body gatewayId/nodeId != topic"], ctx);
  }

  // 6. Binding: only the gateway the node was provisioned to may speak for it.
  const binding = await store.getBinding(t.nodeId);
  if (binding === null) return reject("unknown_node", [`no META for ${t.nodeId}`], ctx);
  if (binding.gatewayId !== t.gatewayId)
    return reject("wrong_gateway", [`${t.nodeId} is bound to another gateway`], ctx);

  // 7. Map (shared/src/storage.ts) and write with the documented guards.
  const ids = { nodeId: t.nodeId, gatewayId: t.gatewayId };
  const w: WriteSummary = {
    historyWritten: 0,
    historyDuplicate: 0,
    latestApplied: 0,
    latestStale: 0,
  };
  const at = msg.receivedAtMs;
  switch (t.kind) {
    case "telemetry": {
      const tm = body as Telemetry;
      if ((await store.putHistory(historyItemFromReading(ids, tm, "live", at))) === "written")
        w.historyWritten++;
      else w.historyDuplicate++;
      await applyLatest(store, ids, latestPatchesFromTelemetry(tm, at), w);
      break;
    }
    case "state": {
      const st = body as State;
      await applyLatest(store, ids, latestPatchesFromState(st, at), w);
      if (st.cmdSeq > 0) await store.raiseCmdSeq(t.nodeId, st.cmdSeq);
      break;
    }
    case "backfill": {
      // Offline recovery: each reading keeps its ORIGINAL ts/rxTs and becomes its own TS#
      // item (src=backfill). LATEST is deliberately never touched, so stale buffered data
      // can't replace the newer live status. A reading already received live collides on
      // the same TS# key and is stored once.
      const bf = body as Backfill;
      for (const reading of bf.readings) {
        const r = await store.putHistory(
          historyItemFromReading(ids, reading, "backfill", at, bf.batchId),
        );
        if (r === "written") w.historyWritten++;
        else w.historyDuplicate++;
      }
      break;
    }
    case "cmd/ack": {
      // The CMD# key is NODE#<this node>/CMD#<cmdId>, so a gateway can only resolve
      // commands of nodes bound to it; the condition (pending AND same seq) stops replays
      // and late duplicates from flipping an already-resolved command.
      const ack = body as CommandAck;
      const { command, latest } = patchesFromAck(ack, at);
      // A gateway carries no reportedState, so it can never vouch that a NODE applied a
      // command. Its `applied` is only valid for commands the gateway executes itself
      // (startPairing). The stored command type decides, inside the same conditional
      // write, so there is no read-then-write race.
      const allowedTypes =
        ack.origin === "gateway" && ack.result === "applied" ? GATEWAY_COMMAND_TYPES : undefined;
      const res = await store.ackCommand(t.nodeId, ack.cmdId, ack.seq, command, allowedTypes);
      w.command = res;
      if (res === "unknown")
        return reject("unknown_command", [`no CMD#${ack.cmdId} for ${t.nodeId}`], ctx);
      if (res === "type_mismatch")
        return reject(
          "gateway_applied_node_command",
          [`gateway ack 'applied' for node command CMD#${ack.cmdId}`],
          ctx,
        );
      if (res === "conflict")
        return reject(
          "ack_conflict",
          [`CMD#${ack.cmdId} not pending with seq ${String(ack.seq)}`],
          ctx,
        );
      // Device-reported control state goes to LATEST only when the ack resolved the
      // command now (on a redelivery the same patch would just be stale anyway).
      if (res === "applied" && latest !== null) await applyLatest(store, ids, [latest], w);
      break;
    }
  }
  const nothingNew = w.historyWritten === 0 && w.latestApplied === 0 && w.command !== "applied";
  return { result: nothingNew ? "noop" : "stored", kind: t.kind, ...ids, writes: w };
}

/**
 * Helper for adapters: classifies a failed ack condition as type mismatch, duplicate,
 * conflict or unknown. A stored command without a `type` never satisfies `allowedTypes`.
 */
export function classifyFailedAck(
  stored: (Pick<CommandItem, "status" | "seq"> & { type?: CommandType }) | undefined,
  seq: number,
  update: CommandAckUpdate,
  allowedTypes?: readonly CommandType[],
): AckApplyResult {
  if (stored === undefined) return "unknown";
  if (
    allowedTypes !== undefined &&
    (stored.type === undefined || !allowedTypes.includes(stored.type))
  )
    return "type_mismatch";
  return stored.seq === seq && stored.status === update.status ? "duplicate" : "conflict";
}

/**
 * Writes a gateway STATUS patch and, on an online/offline transition, its EV# history
 * item. Never touches node partitions.
 */
async function storeGatewayPatch(
  store: IngestStore,
  patch: GatewayStatusPatch,
  kind: "status" | "presence",
): Promise<IngestOutcome> {
  const res = await store.patchGatewayStatus(patch);
  const ev = res.transition ? gatewayEventItem(patch) : null;
  const event = ev === null ? "none" : await store.putGatewayEvent(ev);
  const writes: WriteSummary = {
    historyWritten: 0,
    historyDuplicate: 0,
    latestApplied: 0,
    latestStale: 0,
    gateway: { ...res, event },
  };
  const changed = res.onlineApplied || res.detailApplied || event === "written";
  return { result: changed ? "stored" : "noop", kind, gatewayId: patch.gatewayId, writes };
}

/** Max bytes of a presence event (AWS's own events are well under 1 KiB). */
const MAX_PRESENCE_BYTES = 4096;

/**
 * AWS only: stores one IoT Core lifecycle event (presence IoT Rule → presence Lambda), the
 * online/offline source of truth (ADR-0010 §3). `event` is the rule's SELECT output.
 * Reserved `$aws/` topics can't be published by clients, but the event is still validated
 * strictly (Zero Trust: the Lambda does not trust its trigger's shape either). Never
 * throws for bad input; store failures propagate so the invocation is retried.
 */
export async function ingestPresence(
  event: unknown,
  receivedAtMs: number,
  store: IngestStore,
): Promise<IngestOutcome> {
  if (JSON.stringify(event ?? null).length > MAX_PRESENCE_BYTES)
    return reject("oversize", ["presence event too large"]);
  const p = PresenceEvent.safeParse(event);
  if (!p.success) return reject("schema", summarizeIssues(p.error), { kind: "presence" });
  const patch = gatewayPatchFromPresence(p.data, receivedAtMs);
  if (patch === null) {
    const writes: WriteSummary = {
      historyWritten: 0,
      historyDuplicate: 0,
      latestApplied: 0,
      latestStale: 0,
    };
    return { result: "noop", kind: "presence", gatewayId: p.data.clientId, writes };
  }
  return storeGatewayPatch(store, patch, "presence");
}
