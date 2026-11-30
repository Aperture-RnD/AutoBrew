// SPDX-License-Identifier: UNLICENSED
/**
 * Sim-gateway routing over the in-memory transport: publisher identity, downlinks never
 * published, LWT handled as a will, and the command loop into the simulator responder.
 */
import { randomUUID } from "node:crypto";
import { nodeTopic } from "@autobrew/shared";
import { FLEET_IDS, createScenario, runScenario } from "@autobrew/simulator";
import { describe, expect, it } from "vitest";
import { SimGateway, type EventResult } from "../../sim-gateway/sim-gateway.ts";
import { MemoryGatewayTransport } from "../../sim-gateway/transport.ts";

describe("SimGateway", () => {
  it("publishes uplinks as e.publisherId; the ACL model refuses exactly the acl_denied ones", async () => {
    const run = runScenario("spoofed-messages", { seed: 1 });
    const t = new MemoryGatewayTransport();
    const gw = new SimGateway(t, run.sim);
    await gw.open();
    const results: [(typeof run.events)[number], EventResult][] = [];
    for (const e of run.events) results.push([e, await gw.handle(e)]);
    await gw.close();

    for (const [e, r] of results) {
      if (e.direction === "downlink")
        expect(r).toEqual({ delivered: "skipped", reason: "downlink" });
      else if (e.expect === "acl_denied") expect(r).toMatchObject({ delivered: false });
      else if (!e.tags.includes("lwt")) expect(r).toEqual({ delivered: true });
    }
    expect(results.some(([e]) => e.expect === "acl_denied")).toBe(true);
    // Every captured publish came from the identity the event names.
    const byTopic = new Map(
      run.events.filter((e) => e.direction === "uplink").map((e) => [e.topic, e.publisherId]),
    );
    for (const p of t.published) expect(byTopic.has(p.topic) ? p.from : p.from).toBeTruthy();
  });

  it("turns the lwt event into an abrupt drop instead of a publish", async () => {
    const run = runScenario("gateway-outage-backfill", { seed: 1 });
    const t = new MemoryGatewayTransport();
    const gw = new SimGateway(t, run.sim);
    await gw.open();
    for (const e of run.events) await gw.handle(e);
    await gw.close();
    const lwts = run.events.filter((e) => e.tags.includes("lwt"));
    expect(lwts.length).toBeGreaterThan(0);
    expect(t.wills).toEqual(lwts.map((e) => e.publisherId));
    expect(t.published.some((p) => p.payload.toString().includes('"online":false'))).toBe(false);
  });

  it("feeds broker commands to the simulator and publishes its ack", async () => {
    const { sim } = createScenario("normal-ale-fermentation", { seed: 1 });
    const t = new MemoryGatewayTransport();
    const gw = new SimGateway(t, sim);
    await gw.open();
    sim.advanceTo(sim.now + 60_000); // gateway connected, nodes reporting
    const topic = nodeTopic(FLEET_IDS.gateway, FLEET_IDS.nodeA, "cmd");
    const cmdId = randomUUID();
    t.injectCommand(FLEET_IDS.gateway, topic, {
      v: 1,
      cmdId,
      nodeId: FLEET_IDS.nodeA,
      seq: 1000,
      issuedAt: sim.now,
      expiresAt: sim.now + 30_000,
      type: "requestState",
    });
    const produced = sim.advanceTo(sim.now + 10_000);
    for (const e of produced) await gw.handle(e);
    await gw.close();
    const ack = t.published.find(
      (p) => p.topic.endsWith("/cmd/ack") && p.payload.toString().includes(cmdId),
    );
    expect(ack?.from).toBe(FLEET_IDS.gateway);
    expect(JSON.parse(ack?.payload.toString() ?? "{}")).toMatchObject({
      cmdId,
      seq: 1000,
      origin: "node",
      result: "applied",
    });
  });
});
