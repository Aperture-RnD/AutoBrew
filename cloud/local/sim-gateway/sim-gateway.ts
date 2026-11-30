// SPDX-License-Identifier: UNLICENSED
/**
 * Sim-gateway: puts an `@autobrew/simulator` Simulation on a real (or in-memory) MQTT
 * transport, as one client per gateway identity.
 *
 * Routing rules (from tools/simulator/README.md, "MQTT transport"):
 *  - Only `direction === 'uplink'` events are published, and always by the client whose
 *    identity is `e.publisherId`. Spoof events therefore come from the identity a real
 *    attacker would hold, and it is the BROKER ACL that must refuse them. A `downlink` is
 *    the scenario acting as the cloud and is never sent from a gateway identity.
 *  - The `lwt` event is not published: each client has it configured as its MQTT Last
 *    Will. When it appears in the stream, the link is dropped abruptly so the broker
 *    publishes the will itself; the next uplink from that gateway reconnects.
 *  - Commands arriving on `.../node/+/cmd` (published by the real API) go to
 *    `sim.deliverCommand`, after `sim.observeCommandSeq` so scenario-issued seqs stay
 *    above API-issued ones. The simulator's responder produces acks/state as new events.
 */
import { CommandSeq, NodeId } from "@autobrew/shared";
import { FLEET_IDS, encodePayload, type SimEvent, type Simulation } from "@autobrew/simulator";
import type { GatewayLink, GatewayTransport, PublishResult } from "./transport.ts";

/** What happened to one event. */
export type EventResult =
  PublishResult | { delivered: "lwt" } | { delivered: "skipped"; reason: string };

/** Options for {@link SimGateway}. */
export interface SimGatewayOptions {
  /** Identities to open besides `sim.gateways` (default: the rogue gateway for spoof tests). */
  extraIdentities?: string[];
  /** Called for every command received from the broker (after it was handed to the sim). */
  onCommand?: (topic: string) => void;
}

/** Drives one Simulation over a transport. */
export class SimGateway {
  private readonly links = new Map<string, GatewayLink>();
  private readonly transport: GatewayTransport;
  private readonly sim: Simulation;
  private readonly opts: SimGatewayOptions;
  /** Serializes publishes so the broker sees events in stream order. */
  private chain: Promise<unknown> = Promise.resolve();

  /** @param transport link factory @param sim the simulation whose events are played */
  constructor(transport: GatewayTransport, sim: Simulation, opts: SimGatewayOptions = {}) {
    this.transport = transport;
    this.sim = sim;
    this.opts = opts;
  }

  /** Opens a link per simulated gateway (+ extra identities) and wires the command path. */
  async open(): Promise<void> {
    const ids = [
      ...this.sim.gateways.keys(),
      ...(this.opts.extraIdentities ?? [FLEET_IDS.rogueGateway]),
    ];
    for (const id of new Set(ids)) {
      const link = await this.transport.open(id);
      link.onCommand((cmd) => {
        let json: unknown;
        try {
          json = JSON.parse(Buffer.from(cmd.payload).toString("utf8"));
        } catch {
          return; // not JSON: a real gateway drops it (it can't even ack without a cmdId)
        }
        // Keep the scenario's own command seqs above the ones the real API issued.
        const p = json as { nodeId?: unknown; seq?: unknown } | null;
        const n = NodeId.safeParse(p?.nodeId);
        const s = CommandSeq.safeParse(p?.seq);
        if (n.success && s.success) this.sim.observeCommandSeq(n.data, s.data);
        // The simulated gateway re-validates and routes it like firmware would (topic
        // nodeId == body nodeId, freshness, bonded node only) and emits the ack events.
        this.sim.deliverCommand(cmd.topic, json);
        this.opts.onCommand?.(cmd.topic);
      });
      this.links.set(id, link);
    }
  }

  /**
   * Handles one event in stream order (queued behind earlier ones). Resolves with what the
   * broker did with it.
   */
  handle(e: SimEvent): Promise<EventResult> {
    const next = this.chain.then(() => this.handleNow(e));
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Implementation of {@link handle}. */
  private async handleNow(e: SimEvent): Promise<EventResult> {
    if (e.direction !== "uplink") return { delivered: "skipped", reason: "downlink" };
    const link = this.links.get(e.publisherId);
    if (link === undefined)
      return { delivered: "skipped", reason: `no identity for ${e.publisherId}` };
    if (e.tags.includes("lwt")) {
      // Let the broker publish the configured Last Will (it equals this event's payload).
      await link.drop("abrupt");
      return { delivered: "lwt" };
    }
    return link.publish(e.topic, Buffer.from(encodePayload(e), "utf8"), {
      qos: e.qos,
      retain: e.retain,
    });
  }

  /** Waits for queued publishes, then closes every link. */
  async close(): Promise<void> {
    await this.chain;
    for (const l of this.links.values()) await l.close();
    this.links.clear();
  }
}
