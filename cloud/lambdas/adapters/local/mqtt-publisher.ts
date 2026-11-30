// SPDX-License-Identifier: UNLICENSED
/**
 * Local CommandPublisher: publishes commands to Mosquitto over mutual TLS as `svc.api`,
 * the only identity whose ACL may write `autobrew/v1/gw/+/node/+/cmd` (and nothing
 * else) — the local mirror of the sendCommand Lambda's `iot:Publish` grant. QoS 1: the
 * promise resolves on PUBACK. Reconnects lazily with backoff on the next publish.
 */
import mqtt, { type MqttClient } from "mqtt";
import { mqttOptionsFor, type IdentityOptions } from "../../../local/lib/mqtt-identity.ts";
import type { CommandPublisher } from "../../core/ports.ts";

/** MQTT publisher bound to one service identity. */
export class MqttCommandPublisher implements CommandPublisher {
  private client: MqttClient | undefined;
  private connecting: Promise<MqttClient> | undefined;
  private readonly identity: string;
  private readonly opts: IdentityOptions;

  /** @param identity broker identity (cert CN), default `svc.api` */
  constructor(identity = "svc.api", opts: IdentityOptions = {}) {
    this.identity = identity;
    this.opts = opts;
  }

  /** Connects once; concurrent callers share the attempt. */
  private async connect(): Promise<MqttClient> {
    if (this.client?.connected === true) return this.client;
    this.connecting ??= mqtt
      .connectAsync({ ...mqttOptionsFor(this.identity, { protocolVersion: 5, ...this.opts }) })
      .then((c) => {
        this.client = c;
        return c;
      })
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  /**
   * Publishes with QoS 1 and fails if the broker refuses it (MQTT 5 reason code ≥ 0x80,
   * e.g. 135 "not authorized" when the ACL denies the topic).
   */
  async publish(topic: string, payload: string): Promise<void> {
    const c = await this.connect();
    const packet = await c.publishAsync(topic, payload, { qos: 1, retain: false });
    const rc = (packet as { reasonCode?: number } | undefined)?.reasonCode ?? 0;
    if (rc >= 0x80) throw new Error(`broker refused publish (reason ${String(rc)})`);
  }

  /** Closes the connection. */
  async close(): Promise<void> {
    await this.client?.endAsync();
    this.client = undefined;
  }
}
