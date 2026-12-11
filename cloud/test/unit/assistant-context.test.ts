// SPDX-License-Identifier: UNLICENSED
/**
 * Assistant retrieval: only the caller's own nodes (ownership edges by `sub`), scoped
 * requests re-checked, the 10-node cap, newest-first history slices, and the history
 * summary (stats, hourly means, gaps, backfill count) computed from stored items.
 */
import { keys, type HistoryItem, type OwnershipItem } from "@autobrew/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  HISTORY_SLICE_LIMIT,
  retrieveAssistantContext,
  summarizeHistory,
} from "../../lambdas/core/assistant-context.ts";
import { HttpError } from "../../lambdas/core/http.ts";
import type { ApiStore } from "../../lambdas/core/ports.ts";
import { A, ALICE, B, BOB, C, createWorld } from "../helpers/world.ts";

type World = Awaited<ReturnType<typeof createWorld>>;
let w: World;

beforeEach(async () => {
  w = await createWorld();
  expect((await w.claim(ALICE, A)).status).toBe(201);
  expect((await w.claim(ALICE, B)).status).toBe(201);
  expect((await w.claim(BOB, C)).status).toBe(201);
});

describe("retrieveAssistantContext: ownership", () => {
  it("returns only the caller's nodes", async () => {
    const alice = await retrieveAssistantContext(w.store, ALICE, undefined, w.now());
    expect(alice.nodes.map((n) => n.nodeId).sort()).toEqual([A, B].sort());
    const bob = await retrieveAssistantContext(w.store, BOB, undefined, w.now());
    expect(bob.nodes.map((n) => n.nodeId)).toEqual([C]);
    expect(JSON.stringify(bob)).not.toContain(A);
    expect(JSON.stringify(bob)).not.toContain(B);
  });

  it("a scope containing a node the caller doesn't own is 404 (never retrieved)", async () => {
    const err = await retrieveAssistantContext(w.store, BOB, [C, A], w.now()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe("not_found");
  });

  it("a scope narrows retrieval", async () => {
    const ctx = await retrieveAssistantContext(w.store, ALICE, [B], w.now());
    expect(ctx.nodes.map((n) => n.nodeId)).toEqual([B]);
  });

  it("an account with no nodes gets an empty context", async () => {
    const ctx = await retrieveAssistantContext(
      w.store,
      "0c0c0000-0000-4000-8000-000000000003",
      undefined,
      w.now(),
    );
    expect(ctx.nodes).toEqual([]);
  });
});

describe("retrieveAssistantContext: data", () => {
  it("carries latest readings, connectivity, gateway status and 24 h history", async () => {
    const ctx = await retrieveAssistantContext(w.store, ALICE, [A], w.now());
    const n = ctx.nodes[0];
    expect(n?.latest?.channels.some((c) => c.kind === "temperature")).toBe(true);
    expect(n?.connectivity).toBeDefined();
    expect(n?.history24h?.readings).toBeGreaterThan(0);
    expect(n?.history24h?.channels.some((c) => c.kind === "temperature")).toBe(true);
    expect(ctx.generatedAt).toBe(new Date(w.now()).toISOString());
  });

  it("caps an unscoped question at 10 nodes, most recently seen first", async () => {
    const owned: OwnershipItem[] = Array.from({ length: 12 }, (_u, i) => {
      const nodeId = `n-c0ffee00000000${String(10 + i)}`;
      return {
        ...keys.ownership("u", nodeId),
        nodeId,
        claimedAt: "2026-01-01T00:00:00.000Z",
        settings: { displayName: `N${String(i)}`, channelLabels: [], outputLabels: [] },
      };
    });
    const latest = new Map(
      owned.map((o, i) => [
        o.nodeId,
        {
          ...keys.nodeLatest(o.nodeId),
          sk: "LATEST" as const,
          nodeId: o.nodeId,
          gatewayId: "gw-0000000000000001",
          lastSeenAt: new Date(Date.UTC(2026, 10, 30, 0, i)).toISOString(),
        },
      ]),
    );
    const store = {
      listOwnerships: () => Promise.resolve(owned),
      batchGetLatest: () => Promise.resolve(latest),
      getMeta: () => Promise.resolve(null),
      getGatewayStatus: () => Promise.resolve(null),
      queryHistory: () => Promise.resolve({ items: [], lastSk: null }),
    } as unknown as ApiStore;
    const ctx = await retrieveAssistantContext(store, "u", undefined, Date.UTC(2026, 10, 30, 1));
    expect(ctx.nodes).toHaveLength(10);
    expect(ctx.omittedNodes).toBe(2);
    expect(ctx.nodes[0]?.name).toBe("N11");
    expect(ctx.nodes.map((n) => n.name)).not.toContain("N0");
  });

  it("reads history as three newest-first slices of one page each", async () => {
    const calls: { fromSk: string; toSk: string; limit: number }[] = [];
    const store = {
      getOwnership: (_s: string, id: string) =>
        Promise.resolve({
          ...keys.ownership("u", id),
          nodeId: id,
          claimedAt: "2026-01-01T00:00:00.000Z",
          settings: { displayName: "X", channelLabels: [], outputLabels: [] },
        }),
      batchGetLatest: () => Promise.resolve(new Map()),
      getMeta: () => Promise.resolve(null),
      getGatewayStatus: () => Promise.resolve(null),
      queryHistory: (_id: string, q: { fromSk: string; toSk: string; limit: number }) => {
        calls.push(q);
        return Promise.resolve({ items: [], lastSk: null });
      },
    } as unknown as ApiStore;
    const now = Date.parse("2026-11-30T12:00:00.000Z");
    await retrieveAssistantContext(store, "u", [A], now);
    expect(calls.map((c) => [c.fromSk, c.toSk])).toEqual([
      [`TS#2026-11-30T04:00:00.000Z`, `TS#2026-11-30T12:00:00.000Z`],
      [`TS#2026-11-29T20:00:00.000Z`, `TS#2026-11-30T03:59:59.999Z`],
      [`TS#2026-11-29T12:00:00.000Z`, `TS#2026-11-29T19:59:59.999Z`],
    ]);
    expect(calls.every((c) => c.limit === HISTORY_SLICE_LIMIT)).toBe(true);
  });
});

describe("summarizeHistory", () => {
  const owner: OwnershipItem = {
    ...keys.ownership("u", A),
    nodeId: A,
    claimedAt: "2026-01-01T00:00:00.000Z",
    settings: {
      displayName: "Fermenter A",
      channelLabels: [{ ch: 0, label: "Wort temp" }],
      outputLabels: [],
    },
  };
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const item = (minutesAgo: number, temp: number | null, src: "live" | "backfill" = "live") => {
    const ts = now - minutesAgo * 60_000;
    return {
      ...keys.nodeHistory(A, ts),
      nodeId: A,
      gatewayId: "gw-0000000000000001",
      src,
      ts: new Date(ts).toISOString(),
      rxTs: new Date(ts).toISOString(),
      ingestedAt: new Date(ts).toISOString(),
      seq: minutesAgo,
      mode: "auto",
      channels: [
        temp === null
          ? { ch: 0, kind: "temperature", unit: "degC", value: null, status: "fault" }
          : { ch: 0, kind: "temperature", unit: "degC", value: temp, status: "ok" },
      ],
      outputs: [],
      faults: [],
      ttl: 1,
    } as HistoryItem;
  };

  it("computes stats over ok readings, counts faults and backfill, finds gaps", () => {
    const items = [
      item(120, 18.004),
      item(119, 20.0, "backfill"),
      item(118, null),
      // 100-minute gap (outage)
      item(18, 19.0),
      item(17, 19.5),
    ];
    const h = summarizeHistory(owner, items, false, now, 30);
    expect(h?.readings).toBe(5);
    expect(h?.backfilledReadings).toBe(1);
    const c = h?.channels[0];
    expect(c).toMatchObject({ label: "Wort temp", min: 18, max: 20, first: 18, last: 19.5 });
    expect(c?.mean).toBeCloseTo(19.13, 2);
    expect(c?.okReadings).toBe(4);
    expect(c?.faultReadings).toBe(1);
    expect(h?.gaps[0]).toMatchObject({ minutes: 100, from: "2026-11-30T10:02:00.000Z" });
    // The stretch from the last reading until now (17 min) is also a gap.
    expect(h?.gaps.map((g) => g.minutes)).toContain(17);
    expect(h?.hourly?.length).toBeGreaterThan(0);
  });

  it("returns null with no readings", () => {
    expect(summarizeHistory(owner, [], false, now, 30)).toBeNull();
  });

  it("leaves channels the owner hid (no sensor fitted) out of the history", () => {
    const hiddenOwner: OwnershipItem = {
      ...owner,
      settings: { ...owner.settings, hiddenChannels: [0] },
    };
    const h = summarizeHistory(hiddenOwner, [item(10, 19), item(5, null)], false, now, 30);
    expect(h?.channels).toEqual([]);
  });
});
