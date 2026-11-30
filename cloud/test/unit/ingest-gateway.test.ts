// SPDX-License-Identifier: UNLICENSED
/**
 * Ingest core additions of phase 2D: gateway status / Last Will storage (ADR-0010) in both
 * presence modes, AWS lifecycle events, and dead-lettering a gateway `applied` ack for a
 * node command. In-memory store (same conditions as DynamoDB; the local-stack suite
 * repeats the key cases against DynamoDB Local).
 */
import { describe, expect, it } from "vitest";
import { MemoryIngestStore } from "../../lambdas/adapters/memory/memory-ingest-store.ts";
import { ingestMessage, ingestPresence } from "../../lambdas/core/ingest.ts";

const GW = "gw-51a000000001";
const NODE = "n-51a0000000000001";
const T0 = Date.UTC(2026, 9, 28, 12, 0, 0);
const CMD = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";

const enc = (o: unknown): Uint8Array => Buffer.from(JSON.stringify(o), "utf8");
const statusMsg = (online: boolean, extra: Record<string, unknown> = {}) => ({
  topic: `autobrew/v1/gw/${GW}/status`,
  payload: enc({ v: 1, gatewayId: GW, online, ...extra }),
});

describe("gateway status (local mode: status + Last Will are authoritative)", () => {
  it("stores STATUS and one EV# per transition, with the buffered count at reconnect", async () => {
    const store = new MemoryIngestStore(new Map([[NODE, GW]]));
    const a = await ingestMessage(
      { ...statusMsg(true, { ts: T0, buffered: 0 }), receivedAtMs: T0 + 5 },
      store,
    );
    expect(a.result).toBe("stored");
    // Last Will: no ts; the broker publishes it at disconnect.
    await ingestMessage({ ...statusMsg(false), receivedAtMs: T0 + 300_000 }, store);
    await ingestMessage(
      { ...statusMsg(true, { ts: T0 + 900_000, buffered: 20 }), receivedAtMs: T0 + 900_010 },
      store,
    );
    // Retained-message redelivery after a bridge reconnect: same message, no new event.
    const again = await ingestMessage(
      { ...statusMsg(true, { ts: T0 + 900_000, buffered: 20 }), receivedAtMs: T0 + 950_000 },
      store,
    );
    expect(again.result).toBe("noop");

    const st = store.gateways.get(GW);
    expect(st).toMatchObject({
      online: true,
      since: new Date(T0 + 900_000).toISOString(),
      buffered: 20,
    });
    const events = [...store.gatewayEvents.values()].map((e) => [e.online, e.buffered, e.source]);
    expect(events).toEqual([
      [true, 0, "status"],
      [false, undefined, "status"],
      [true, 20, "status"],
    ]);
  });

  it("never writes node partitions and rejects a status for another gateway", async () => {
    const store = new MemoryIngestStore(new Map([[NODE, GW]]));
    const r = await ingestMessage(
      {
        topic: `autobrew/v1/gw/${GW}/status`,
        payload: enc({ v: 1, gatewayId: "gw-51a0000000ff", online: true }),
        receivedAtMs: T0,
      },
      store,
    );
    expect(r).toMatchObject({ result: "rejected", reason: "id_mismatch" });
    expect(store.gateways.size).toBe(0);
    expect(store.latest.size).toBe(0);
  });
});

describe("gateway status (AWS mode: IoT Core lifecycle events are the source of truth)", () => {
  it("a gateway cannot declare itself online; status only adds detail", async () => {
    const store = new MemoryIngestStore();
    await ingestMessage(
      { ...statusMsg(true, { ts: T0, buffered: 7, fw: "1.0.0" }), receivedAtMs: T0 },
      store,
      { gatewayPresence: "lifecycle" },
    );
    expect(store.gateways.get(GW)?.online).toBeUndefined();
    expect(store.gateways.get(GW)?.buffered).toBe(7);
    expect(store.gatewayEvents.size).toBe(0);

    const c = await ingestPresence(
      { clientId: GW, timestamp: T0 + 1, eventType: "connected", versionNumber: 4 },
      T0 + 2,
      store,
    );
    expect(c.result).toBe("stored");
    expect(store.gateways.get(GW)).toMatchObject({ online: true, onlineSource: "presence" });
    const d = await ingestPresence(
      {
        clientId: GW,
        timestamp: T0 + 60_000,
        eventType: "disconnected",
        disconnectReason: "CONNECTION_LOST",
      },
      T0 + 60_001,
      store,
    );
    expect(d.result).toBe("stored");
    expect([...store.gatewayEvents.values()].map((e) => [e.online, e.reason])).toEqual([
      [true, undefined],
      [false, "CONNECTION_LOST"],
    ]);
  });

  it("ignores DUPLICATE_CLIENTID disconnects and out-of-order events", async () => {
    const store = new MemoryIngestStore();
    await ingestPresence(
      { clientId: GW, timestamp: T0 + 10, eventType: "connected" },
      T0 + 10,
      store,
    );
    const kicked = await ingestPresence(
      {
        clientId: GW,
        timestamp: T0 + 20,
        eventType: "disconnected",
        disconnectReason: "DUPLICATE_CLIENTID",
      },
      T0 + 20,
      store,
    );
    expect(kicked.result).toBe("noop");
    const late = await ingestPresence(
      {
        clientId: GW,
        timestamp: T0 + 5,
        eventType: "disconnected",
        disconnectReason: "CONNECTION_LOST",
      },
      T0 + 30,
      store,
    );
    expect(late.result).toBe("noop");
    expect(store.gateways.get(GW)?.online).toBe(true);
  });

  it("dead-letters malformed presence events", async () => {
    const store = new MemoryIngestStore();
    for (const bad of [
      null,
      { clientId: "svc.api", timestamp: T0, eventType: "connected" },
      { clientId: GW, timestamp: T0, eventType: "connected", ipAddress: "192.0.2.10" },
      { clientId: GW, timestamp: T0, eventType: "subscribed" },
    ]) {
      expect((await ingestPresence(bad, T0, store)).result).toBe("rejected");
    }
    expect(store.gateways.size).toBe(0);
  });
});

describe("gateway acks", () => {
  const ack = (result: "applied" | "rejected", extra: Record<string, unknown> = {}) => ({
    topic: `autobrew/v1/gw/${GW}/node/${NODE}/cmd/ack`,
    payload: enc({
      v: 1,
      gatewayId: GW,
      nodeId: NODE,
      cmdId: CMD,
      seq: 7,
      ts: T0,
      origin: "gateway",
      result,
      ...extra,
    }),
    receivedAtMs: T0 + 1,
  });

  it("dead-letters a gateway `applied` ack for a node command and leaves it pending", async () => {
    const store = new MemoryIngestStore(new Map([[NODE, GW]]));
    store.addPendingCommand({ cmdId: CMD, nodeId: NODE, seq: 7, type: "setMode" });
    const r = await ingestMessage(ack("applied"), store);
    expect(r).toMatchObject({ result: "rejected", reason: "gateway_applied_node_command" });
    expect([...store.commands.values()][0]?.status).toBe("pending");
  });

  it("accepts a gateway `applied` for startPairing and a gateway `rejected` for a node command", async () => {
    const store = new MemoryIngestStore(new Map([[NODE, GW]]));
    store.addPendingCommand({ cmdId: CMD, nodeId: NODE, seq: 7, type: "startPairing" });
    expect((await ingestMessage(ack("applied"), store)).result).toBe("stored");

    const store2 = new MemoryIngestStore(new Map([[NODE, GW]]));
    store2.addPendingCommand({ cmdId: CMD, nodeId: NODE, seq: 7, type: "setOutput" });
    const r = await ingestMessage(ack("rejected", { reason: "node_unreachable" }), store2);
    expect(r.result).toBe("stored");
    expect([...store2.commands.values()][0]).toMatchObject({
      status: "rejected",
      reason: "node_unreachable",
    });
  });
});
