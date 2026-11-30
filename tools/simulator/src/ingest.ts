/**
 * Reference ingest check: the same accept/reject decisions the broker ACL plus the
 * cloud ingest path make for an uplink (architecture §4–5), in the same order. Tests use
 * it to prove invalid simulator messages fail for the INTENDED reason; the phase 2C
 * rule-bridge tests can compare their own decisions against it.
 */
import {
  Backfill,
  CommandAck,
  GatewayStatus,
  MAX_WIRE_PAYLOAD_BYTES,
  State,
  Telemetry,
  parseTopic,
} from '@autobrew/shared';
import { encodePayload, payloadBytes, type RejectionReason, type SimEvent } from './events.js';

/** Result of checking one uplink. */
export type IngestResult =
  | { ok: true; kind: 'telemetry' | 'state' | 'backfill' | 'cmd/ack' | 'status'; gatewayId: string; nodeId: string | null; message: unknown }
  | { ok: false; reason: RejectionReason; detail?: string };

const SCHEMAS = { telemetry: Telemetry, state: State, backfill: Backfill, 'cmd/ack': CommandAck } as const;

/**
 * Checks an uplink event.
 * @param bindings nodeId -> bound gatewayId (the `NODE#id/META` items).
 */
export function checkIngest(
  e: Pick<SimEvent, 'topic' | 'payload' | 'raw' | 'publisherId'>,
  bindings: ReadonlyMap<string, string>,
): IngestResult {
  const topic = parseTopic(e.topic);
  // 1. Broker ACL: a gateway identity may only publish under its own topic prefix.
  const prefix = `autobrew/v1/gw/${e.publisherId}/`;
  if (!e.topic.startsWith(prefix)) return { ok: false, reason: 'acl_denied' };
  // 2. Size limit before any parsing.
  if (payloadBytes(e) > MAX_WIRE_PAYLOAD_BYTES) return { ok: false, reason: 'oversize' };
  // 3. JSON.
  let msg: unknown;
  try {
    msg = JSON.parse(encodePayload(e));
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  // 4. Contract topic (uplink kinds only).
  if (!topic || (topic.scope === 'node' && topic.kind === 'cmd')) return { ok: false, reason: 'bad_topic' };
  // 5. Schema for the topic kind, then 6. body IDs == topic IDs.
  if (topic.scope === 'gateway') {
    const r = GatewayStatus.safeParse(msg);
    if (!r.success) return { ok: false, reason: 'schema', detail: r.error.issues[0]?.message ?? '' };
    if (r.data.gatewayId !== topic.gatewayId) return { ok: false, reason: 'id_mismatch' };
    return { ok: true, kind: 'status', gatewayId: topic.gatewayId, nodeId: null, message: r.data };
  }
  const kind = topic.kind as keyof typeof SCHEMAS;
  const r = SCHEMAS[kind].safeParse(msg);
  if (!r.success) return { ok: false, reason: 'schema', detail: r.error.issues[0]?.message ?? '' };
  const body = r.data as { gatewayId: string; nodeId: string };
  if (body.gatewayId !== topic.gatewayId || body.nodeId !== topic.nodeId) return { ok: false, reason: 'id_mismatch' };
  // 7. Binding: the node must exist and be bound to this gateway.
  const bound = bindings.get(topic.nodeId);
  if (bound === undefined) return { ok: false, reason: 'unknown_node' };
  if (bound !== topic.gatewayId) return { ok: false, reason: 'wrong_gateway' };
  return { ok: true, kind, gatewayId: topic.gatewayId, nodeId: topic.nodeId, message: r.data };
}
