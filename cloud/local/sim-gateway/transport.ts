// SPDX-License-Identifier: UNLICENSED
/**
 * Sim-gateway transport seam (phase 2C task 5).
 *
 * `@autobrew/simulator` is transport-agnostic: it produces an ordered event stream and
 * has a command responder (`sim.deliverCommand`). This module defines the narrow
 * interface the sim-gateway (sim-gateway.ts) needs from "a connection that behaves like
 * a gateway's MQTT link", plus two implementations:
 *
 *   - {@link MqttGatewayTransport}: real mTLS connection to the local broker, one client
 *     certificate per gateway identity (secrets/devca/gateways/<id>/), so the broker ACLs
 *     and the rule-bridge see exactly what they would see from an ESP32. Nothing is bypassed.
 *   - {@link MemoryGatewayTransport}: in-process loopback for unit tests.
 *
 * Device behaviour (readings, rules, acks) is NOT implemented here — only transport.
 */
import mqtt, { type MqttClient } from "mqtt";
import { GatewayId, TOPIC_ROOT, gatewayStatusTopic } from "@autobrew/shared";
import { mqttOptionsFor, type IdentityOptions } from "../lib/mqtt-identity.ts";

/** Outcome of one publish as observable by a gateway. */
export type PublishResult =
  | { delivered: true }
  /** Refused (MQTT 5 reason code, e.g. 135 = not authorized, 149 = packet too large), timed out, or link down. */
  | { delivered: false; reason: string };

/** A command received on `.../node/<nodeId>/cmd` for this gateway. */
export interface InboundCommand {
  gatewayId: string;
  topic: string;
  payload: Uint8Array;
  receivedAtMs: number;
}

/** One gateway's link to the broker. */
export interface GatewayLink {
  readonly gatewayId: string;
  /**
   * Publishes as this gateway (reconnecting first if the link was lost). The broker, not
   * this code, decides whether it is allowed.
   */
  publish(
    topic: string,
    payload: Uint8Array,
    opts: { qos: 0 | 1; retain: boolean },
  ): Promise<PublishResult>;
  /** Registers the handler for commands addressed to this gateway's nodes. */
  onCommand(handler: (cmd: InboundCommand) => void): void;
  /**
   * Simulates losing the cloud link. `abrupt` kills the socket so the broker publishes the
   * Last Will (status online=false), exactly like a Wi-Fi drop; `graceful` disconnects
   * (MQTT DISCONNECT discards the will).
   */
  drop(mode: "abrupt" | "graceful"): Promise<void>;
  /** Final close. */
  close(): Promise<void>;
}

/** Factory: opens one link per gateway identity. */
export interface GatewayTransport {
  open(gatewayId: string): Promise<GatewayLink>;
}

/**
 * The gateway's Last Will: exactly the simulator's `lwt` event body. Configured at connect
 * time; the broker publishes it (retained) when the link dies without a DISCONNECT.
 */
export function lastWillPayload(gatewayId: string): Buffer {
  return Buffer.from(JSON.stringify({ v: 1, gatewayId, online: false }));
}

/** Per-publish deadline: a refused-without-reply publish must not hang playback. */
const PUBLISH_TIMEOUT_MS = 5_000;

/** mTLS link to the local broker as gateway `gatewayId`. */
class MqttGatewayLink implements GatewayLink {
  readonly gatewayId: string;
  private client: MqttClient | undefined;
  private handler: ((cmd: InboundCommand) => void) | undefined;
  private readonly identity: IdentityOptions;

  /** Use {@link MqttGatewayTransport.open}. */
  constructor(gatewayId: string, identity: IdentityOptions) {
    // Validated once here so it can be interpolated into topic filters safely.
    this.gatewayId = GatewayId.parse(gatewayId);
    this.identity = identity;
  }

  /** Connects with the LWT configured and subscribes to this gateway's command filter. */
  async connect(): Promise<void> {
    const client = await mqtt.connectAsync({
      ...mqttOptionsFor(this.gatewayId, this.identity),
      will: {
        topic: gatewayStatusTopic(this.gatewayId),
        payload: lastWillPayload(this.gatewayId),
        qos: 1,
        retain: true,
      },
    });
    this.client = client;
    client.on("message", (topic, payload) => {
      this.handler?.({ gatewayId: this.gatewayId, topic, payload, receivedAtMs: Date.now() });
    });
    // The broker may close us (e.g. a packet over max_packet_size from an MQTT 3.1.1
    // client); forget the client so the next publish reconnects.
    client.on("close", () => {
      if (this.client === client) this.client = undefined;
    });
    // Exactly the filter the IoT policy / ACL grants: own gateway, any node, `cmd` only.
    const filter = `${TOPIC_ROOT}/gw/${this.gatewayId}/node/+/cmd`;
    const granted = await client.subscribeAsync(filter, { qos: 1 });
    if (granted.some((g) => g.qos !== 1))
      throw new Error(`broker refused ${filter} for ${this.gatewayId}`);
  }

  /** Publishes; maps broker refusals (MQTT 5 PUBACK reason ≥ 0x80) to `delivered: false`. */
  async publish(
    topic: string,
    payload: Uint8Array,
    opts: { qos: 0 | 1; retain: boolean },
  ): Promise<PublishResult> {
    if (this.client?.connected !== true) await this.connect();
    const c = this.client;
    if (c === undefined) return { delivered: false, reason: "link_down" };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<PublishResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({ delivered: false, reason: "timeout" });
      }, PUBLISH_TIMEOUT_MS);
    });
    const attempt = c
      .publishAsync(topic, Buffer.from(payload), { qos: opts.qos, retain: opts.retain })
      .then((pkt): PublishResult => {
        const rc = (pkt as { reasonCode?: number } | undefined)?.reasonCode ?? 0;
        return rc >= 0x80
          ? { delivered: false, reason: `reason_code_${String(rc)}` }
          : { delivered: true };
      })
      .catch((err: unknown): PublishResult => {
        const rc = (err as { code?: number }).code;
        return {
          delivered: false,
          reason: typeof rc === "number" ? `reason_code_${String(rc)}` : (err as Error).message,
        };
      });
    try {
      return await Promise.race([attempt, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** See {@link GatewayLink.onCommand}. */
  onCommand(handler: (cmd: InboundCommand) => void): void {
    this.handler = handler;
  }

  /** See {@link GatewayLink.drop}. */
  async drop(mode: "abrupt" | "graceful"): Promise<void> {
    const c = this.client;
    this.client = undefined;
    if (c === undefined) return;
    if (mode === "abrupt") {
      // Destroy the TLS socket without DISCONNECT: the broker sees a network failure and
      // publishes the Last Will.
      c.stream.destroy();
      await c.endAsync(true);
    } else {
      await c.endAsync();
    }
  }

  /** See {@link GatewayLink.close}. */
  async close(): Promise<void> {
    await this.drop("graceful");
  }
}

/** Opens real mTLS links (one client cert per gateway). */
export class MqttGatewayTransport implements GatewayTransport {
  private readonly identity: IdentityOptions;

  /** @param identity broker/PKI overrides (MQTT 5 lets callers see PUBACK reason codes) */
  constructor(identity: IdentityOptions = {}) {
    this.identity = identity;
  }

  /** Connects as `gatewayId` using secrets/devca/gateways/<gatewayId>/. */
  async open(gatewayId: string): Promise<GatewayLink> {
    const link = new MqttGatewayLink(gatewayId, this.identity);
    await link.connect();
    return link;
  }
}

/** A message captured by the in-memory transport. */
export interface CapturedPublish {
  from: string;
  topic: string;
  payload: Uint8Array;
  qos: 0 | 1;
  retain: boolean;
}

/**
 * In-memory transport for unit tests: records publishes, lets tests inject commands, and
 * refuses topics outside the sender's own namespace (a model of the broker ACL).
 */
export class MemoryGatewayTransport implements GatewayTransport {
  readonly published: CapturedPublish[] = [];
  readonly wills: string[] = [];
  private readonly handlers = new Map<string, (c: InboundCommand) => void>();

  /** Opens a fake link. */
  open(gatewayId: string): Promise<GatewayLink> {
    const published = this.published;
    const link: GatewayLink = {
      gatewayId,
      publish: (topic, payload, opts) => {
        if (!topic.startsWith(`${TOPIC_ROOT}/gw/${gatewayId}/`)) {
          return Promise.resolve({ delivered: false, reason: "reason_code_135" });
        }
        published.push({ from: gatewayId, topic, payload, qos: opts.qos, retain: opts.retain });
        return Promise.resolve({ delivered: true });
      },
      onCommand: (h) => {
        this.handlers.set(gatewayId, h);
      },
      drop: (mode) => {
        if (mode === "abrupt") this.wills.push(gatewayId); // the broker would publish the LWT
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    };
    return Promise.resolve(link);
  }

  /** Test hook: delivers a command to `gatewayId` (as the broker would). */
  injectCommand(gatewayId: string, topic: string, payload: unknown): void {
    this.handlers.get(gatewayId)?.({
      gatewayId,
      topic,
      payload: Buffer.from(JSON.stringify(payload)),
      receivedAtMs: Date.now(),
    });
  }
}
