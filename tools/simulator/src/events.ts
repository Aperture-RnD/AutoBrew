/**
 * The simulator's output: an ordered stream of MQTT-shaped events. Every transport (MQTT
 * sim-gateway, MSW mock API, tests, the CLI) consumes exactly this shape.
 */

/**
 * Why a deliberately invalid uplink must be rejected, in the order a real deployment
 * checks it (broker ACL -> broker size limit -> ingest parse/topic/schema/IDs/binding).
 * {@link checkIngest} returns the first failing reason; tests assert it equals `expect`.
 */
export type RejectionReason =
  | 'acl_denied' // publisher's identity (cert CN) is not the gateway in the topic
  | 'oversize' // payload larger than MAX_WIRE_PAYLOAD_BYTES
  | 'not_json' // payload is not JSON
  | 'bad_topic' // not one of the contract topics (parseTopic === null)
  | 'schema' // payload fails the zod schema for the topic kind
  | 'id_mismatch' // body gatewayId/nodeId differ from the topic's
  | 'unknown_node' // node has no NODE#id/META (never provisioned)
  | 'wrong_gateway'; // node is bound to a different gateway (META.gatewayId)

/** One simulated MQTT message, in delivery order. */
export interface SimEvent {
  /** Position in the stream (0-based, strictly increasing). */
  index: number;
  /** Simulation time (epoch ms) at which the message is published. */
  at: number;
  /** Concrete MQTT topic. */
  topic: string;
  /**
   * `uplink`: device -> cloud (a gateway publishes it). `downlink`: cloud -> device
   * (a command the scenario issued acting as the cloud; MQTT transports must NOT
   * publish these from a gateway identity — the broker ACL would deny it).
   */
  direction: 'uplink' | 'downlink';
  /** Gateway identity (mTLS cert CN) that publishes this message; `cloud` for downlink. */
  publisherId: string;
  /** JSON payload (what `JSON.stringify` puts on the wire), unless `raw` is set. */
  payload: unknown;
  /** Exact payload bytes when they are not `JSON.stringify(payload)` (e.g. not JSON). */
  raw?: string;
  qos: 0 | 1;
  retain: boolean;
  /** True if the message passes the shared schemas and every ingest check. */
  valid: boolean;
  /** For invalid uplinks: the reason a correct receiver rejects it. */
  expect?: RejectionReason;
  /**
   * Free-form labels for assertions and UIs, e.g. `live`, `backfill`, `lwt`,
   * `qos1-duplicate`, `out-of-order`, `stale`, `spoof:wrong-gateway`, `cmd:replay`.
   */
  tags: string[];
  /** Short human-readable explanation (shown by the CLI and the web scenario picker). */
  note?: string;
}

/** The exact string a transport must publish for `e`. */
export function encodePayload(e: Pick<SimEvent, 'payload' | 'raw'>): string {
  return e.raw ?? JSON.stringify(e.payload);
}

/** UTF-8 byte length of the encoded payload. */
export function payloadBytes(e: Pick<SimEvent, 'payload' | 'raw'>): number {
  return new TextEncoder().encode(encodePayload(e)).length;
}

/** Listener for events as they are produced. */
export type SimEventListener = (e: SimEvent) => void;
