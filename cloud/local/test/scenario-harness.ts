// SPDX-License-Identifier: UNLICENSED
/**
 * Shared helpers for scenario tests: what the cloud would have done for a scenario's
 * downlink (record a pending command), and what outcome each uplink must have.
 */
import { CommandTypeSchema, type CommandType } from "@autobrew/shared";
import { checkIngest, encodePayload, type SimEvent } from "@autobrew/simulator";

/** A pending command the API would have stored before publishing a downlink. */
export interface PendingCommand {
  cmdId: string;
  nodeId: string;
  seq: number;
  /** Stored command type (ingest checks it for gateway `applied` acks). */
  type?: CommandType;
}

/**
 * For a scenario downlink (the simulator acting as the cloud), the CMD# record the real
 * API creates before it publishes. Returns null when the payload has no usable envelope
 * (the API would never have published it; any ack then has nothing to resolve).
 */
export function pendingFromDownlink(e: SimEvent): PendingCommand | null {
  if (e.direction !== "downlink") return null;
  const p = e.payload as {
    cmdId?: unknown;
    nodeId?: unknown;
    seq?: unknown;
    type?: unknown;
  } | null;
  if (typeof p?.cmdId !== "string" || typeof p.nodeId !== "string" || typeof p.seq !== "number")
    return null;
  const type = CommandTypeSchema.safeParse(p.type);
  return {
    cmdId: p.cmdId,
    nodeId: p.nodeId,
    seq: p.seq,
    ...(type.success ? { type: type.data } : {}),
  };
}

/** Expected handling of one uplink according to the simulator's reference checker. */
export type Expected = { kind: "accept" } | { kind: "broker" } | { kind: "dlq"; reason: string };

/** Classifies an uplink: accepted by ingest, refused by the broker ACL, or dead-lettered. */
export function expectedFor(e: SimEvent, bindings: ReadonlyMap<string, string>): Expected {
  const r = checkIngest(e, bindings);
  if (r.ok) return { kind: "accept" };
  if (r.reason === "acl_denied") return { kind: "broker" };
  return { kind: "dlq", reason: r.reason };
}

/** Bytes a transport publishes for `e`. */
export function payloadOf(e: SimEvent): Buffer {
  return Buffer.from(encodePayload(e), "utf8");
}
