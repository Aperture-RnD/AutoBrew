// SPDX-License-Identifier: UNLICENSED
/**
 * Every simulator scenario through the ingest core (in-memory store): each uplink must be
 * accepted or rejected exactly as the simulator's reference `checkIngest` decides, and the
 * storage guarantees (idempotency, backfill never touches LATEST, stale doesn't regress
 * LATEST) must hold. No broker or database needed.
 */
import { keys } from "@autobrew/shared";
import { SCENARIO_NAMES, runScenario, type SimEvent } from "@autobrew/simulator";
import { describe, expect, it } from "vitest";
import { ingestMessage, type IngestOutcome } from "../../../lambdas/core/ingest.ts";
import { MemoryIngestStore } from "../../../lambdas/adapters/memory/memory-ingest-store.ts";
import { expectedFor, payloadOf, pendingFromDownlink } from "../scenario-harness.ts";

/** Runs a scenario's events through ingest; returns the store and per-event outcomes. */
async function ingestScenario(name: string) {
  const run = runScenario(name, { seed: 1 });
  const store = new MemoryIngestStore(run.sim.bindings);
  const results: { e: SimEvent; outcome: IngestOutcome | "broker" }[] = [];
  for (const e of run.events) {
    const pending = pendingFromDownlink(e);
    if (pending !== null) store.addPendingCommand(pending);
    if (e.direction !== "uplink") continue;
    if (expectedFor(e, run.sim.bindings).kind === "broker") {
      results.push({ e, outcome: "broker" });
      continue;
    }
    results.push({
      e,
      outcome: await ingestMessage(
        { topic: e.topic, payload: payloadOf(e), receivedAtMs: e.at },
        store,
      ),
    });
  }
  return { run, store, results };
}

describe("ingest core vs simulator reference decisions", () => {
  it.each(SCENARIO_NAMES)(
    "%s: every uplink accepted/rejected as checkIngest says",
    async (name) => {
      const { run, results } = await ingestScenario(name);
      const mismatches = results
        .map(({ e, outcome }) => {
          const exp = expectedFor(e, run.sim.bindings);
          if (outcome === "broker") return null;
          const got = outcome.result === "rejected" ? `dlq:${outcome.reason}` : "accept";
          const want = exp.kind === "dlq" ? `dlq:${exp.reason}` : "accept";
          return got === want
            ? null
            : `#${String(e.index)} ${e.topic} [${e.tags.join(",")}] want ${want} got ${got}`;
        })
        .filter((m) => m !== null);
      expect(mismatches).toEqual([]);
    },
  );
});

describe("storage guarantees on scenario streams", () => {
  it("gateway-outage-backfill: backfill rows keep original timestamps and never move LATEST", async () => {
    const { store, results } = await ingestScenario("gateway-outage-backfill");
    const backfill = [...store.history.values()].filter((h) => h.src === "backfill");
    expect(backfill.length).toBeGreaterThan(0);
    // Original timestamps: each row's key is its reading time, earlier than when it arrived.
    for (const h of backfill) {
      expect(h.sk).toBe(`TS#${h.ts}`);
      expect(Date.parse(h.ts)).toBeLessThan(Date.parse(h.ingestedAt));
    }
    // LATEST = newest LIVE reading per node; backfill messages report zero LATEST writes.
    for (const [nodeId, latest] of store.latest) {
      const live = [...store.history.values()].filter(
        (h) => h.nodeId === nodeId && h.src === "live",
      );
      expect(latest.tsMs).toBe(Math.max(...live.map((h) => Date.parse(h.ts))));
    }
    for (const { e, outcome } of results) {
      if (
        e.tags.includes("backfill") &&
        outcome !== "broker" &&
        outcome.result !== "rejected" &&
        "writes" in outcome
      ) {
        expect(outcome.writes.latestApplied).toBe(0);
      }
    }
  });

  it("duplicate-and-out-of-order: duplicates stored once, LATEST = max ts", async () => {
    const { store, results } = await ingestScenario("duplicate-and-out-of-order");
    const dups = results.filter(({ e }) => e.tags.includes("qos1-duplicate"));
    expect(dups.length).toBeGreaterThan(0);
    for (const { outcome } of dups) expect(outcome !== "broker" && outcome.result).toBe("noop");
    for (const [nodeId, latest] of store.latest) {
      const all = [...store.history.values()].filter(
        (h) => h.nodeId === nodeId && h.src === "live",
      );
      expect(latest.tsMs).toBe(Math.max(...all.map((h) => Date.parse(h.ts))));
    }
  });

  it("spoofed-messages: stale reading becomes a TS# row but LATEST is unchanged", async () => {
    const { store, results } = await ingestScenario("spoofed-messages");
    const stale = results.filter(({ e }) => e.tags.includes("stale"));
    expect(stale.length).toBeGreaterThan(0);
    for (const { e, outcome } of stale) {
      expect(outcome !== "broker" && outcome.result).toBe("stored");
      if (outcome !== "broker" && "writes" in outcome) {
        expect(outcome.writes.historyWritten).toBe(1);
        expect(outcome.writes.latestApplied).toBe(0);
      }
      const p = e.payload as { nodeId: string; ts: number };
      expect(
        store.history.has(
          `${keys.nodeHistory(p.nodeId, p.ts).pk}/${keys.nodeHistory(p.nodeId, p.ts).sk}`,
        ),
      ).toBe(true);
      expect(store.latest.get(p.nodeId)?.tsMs).toBeGreaterThan(p.ts);
    }
  });

  it("sensor-disconnect-reconnect: the fault and the recovery are both stored", async () => {
    const { store } = await ingestScenario("sensor-disconnect-reconnect");
    const rows = [...store.history.values()].sort((a, b) => a.ts.localeCompare(b.ts));
    const faultIdx = rows.findIndex(
      (h) => h.channels.some((c) => c.status === "fault") && h.faults.includes("sensor_fault"),
    );
    expect(faultIdx).toBeGreaterThanOrEqual(0);
    const faulted = rows[faultIdx];
    const recovered = rows
      .slice(faultIdx)
      .find(
        (h) =>
          h.nodeId === faulted?.nodeId &&
          h.channels.every((c) => c.status === "ok") &&
          !h.faults.includes("sensor_fault"),
      );
    expect(recovered).toBeDefined();
  });
});
