/**
 * MQTT topic contract.
 *
 *   autobrew/v1/gw/{gatewayId}/node/{nodeId}/{telemetry|state|backfill|cmd|cmd/ack}
 *   autobrew/v1/gw/{gatewayId}/status
 *
 * Level numbers (1-based, as used by the IoT Rule SQL `topic(n)` function):
 *   1=autobrew 2=v1 3=gw 4={gatewayId} 5=node 6={nodeId} 7=kind [8=ack]
 *
 * Direction: telemetry/state/backfill/cmd/ack/status are published by the gateway;
 * `cmd` is published by the cloud and subscribed by the gateway. The IoT policy pins
 * each gateway to `autobrew/v1/gw/${iot:Connection.Thing.ThingName}/...`.
 */
import { DEVICE_ID_PATTERN } from './ids.js';

export const TOPIC_ROOT = 'autobrew/v1';

/** Node-scoped topic kinds. */
export const NODE_TOPIC_KINDS = ['telemetry', 'state', 'backfill', 'cmd', 'cmd/ack'] as const;
export type NodeTopicKind = (typeof NODE_TOPIC_KINDS)[number];

/** Kinds published device -> cloud (what the ingest rule subscribes to). */
export const UPLINK_KINDS = ['telemetry', 'state', 'backfill', 'cmd/ack'] as const satisfies readonly NodeTopicKind[];

/**
 * AWS IoT Core lifecycle-event filter used by the presence IoT Rule (ADR-0010): the
 * online/offline source of truth in AWS. Reserved `$aws/` topics cannot be published by
 * clients, so these events can only come from IoT Core itself.
 */
export const PRESENCE_TOPIC_FILTER = '$aws/events/presence/+/+';

/** Throws unless `id` is a valid device ID (prevents topic injection via `/`, `+`, `#`). */
function assertId(id: string, what: string): void {
  if (!DEVICE_ID_PATTERN.test(id)) throw new Error(`invalid ${what}`);
}

/** Builds a node-scoped topic. Throws on an invalid ID instead of producing a bad topic. */
export function nodeTopic(gatewayId: string, nodeId: string, kind: NodeTopicKind): string {
  assertId(gatewayId, 'gatewayId');
  assertId(nodeId, 'nodeId');
  return `${TOPIC_ROOT}/gw/${gatewayId}/node/${nodeId}/${kind}`;
}

/** Builds the gateway status (presence/LWT) topic. */
export function gatewayStatusTopic(gatewayId: string): string {
  assertId(gatewayId, 'gatewayId');
  return `${TOPIC_ROOT}/gw/${gatewayId}/status`;
}

/** Parsed topic. */
export type ParsedTopic =
  | { scope: 'node'; gatewayId: string; nodeId: string; kind: NodeTopicKind }
  | { scope: 'gateway'; gatewayId: string; kind: 'status' };

const NODE_TOPIC_RE = /^autobrew\/v1\/gw\/([^/]+)\/node\/([^/]+)\/(telemetry|state|backfill|cmd|cmd\/ack)$/;
const GW_TOPIC_RE = /^autobrew\/v1\/gw\/([^/]+)\/status$/;

/**
 * Parses a concrete (wildcard-free) topic. Returns `null` for anything that isn't exactly
 * one of the contract topics with valid IDs — callers treat `null` as "drop + DLQ".
 */
export function parseTopic(topic: string): ParsedTopic | null {
  if (topic.length > 256) return null;
  const n = NODE_TOPIC_RE.exec(topic);
  if (n) {
    const [, gatewayId, nodeId, kind] = n;
    if (gatewayId === undefined || nodeId === undefined || kind === undefined) return null;
    if (!DEVICE_ID_PATTERN.test(gatewayId) || !DEVICE_ID_PATTERN.test(nodeId)) return null;
    return { scope: 'node', gatewayId, nodeId, kind: kind as NodeTopicKind };
  }
  const g = GW_TOPIC_RE.exec(topic);
  if (g?.[1] !== undefined && DEVICE_ID_PATTERN.test(g[1])) {
    return { scope: 'gateway', gatewayId: g[1], kind: 'status' };
  }
  return null;
}
