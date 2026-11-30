// SPDX-License-Identifier: UNLICENSED
/**
 * Phase 2C task 5b — scenario integration tests against the RUNNING local stack
 * (`npm run local:up`): simulator → sim-gateway (one mTLS client per gateway identity)
 * → Mosquitto (ACLs) → rule-bridge → DynamoDB Local.
 *
 * For each scenario:
 *   - `acl_denied` events must be refused by the broker (MQTT 5 PUBACK 135);
 *   - every other `expect` must land in the rule-bridge DLQ with that reason (an earlier,
 *     stricter layer refusing it is reported and accepted only for `oversize` and
 *     `bad_topic`, see below);
 *   - valid events are never dead-lettered;
 *   - the final DynamoDB items equal the in-memory reference model (shared
 *     `applyLatestPatch` semantics) fed with the same accepted messages — so idempotency,
 *     stale guards and "backfill never touches LATEST" hold on the real conditional writes.
 *
 * Each scenario gets a fresh table; a dedicated in-process bridge (identity `svc.itest`,
 * clean session) feeds it, so a developer's running `local:bridge` is never disturbed.
 */
import { createHash, randomBytes } from "node:crypto";
import { PutCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  keys,
  type CommandType,
  type GatewayEventItem,
  type GatewayStatusPatch,
  type LatestPatch,
} from "@autobrew/shared";
import { runScenario, type SimEvent } from "@autobrew/simulator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localDocClient } from "../../lib/dynamo.ts";
import { startRuleBridge, type RuleBridge } from "../../rule-bridge/bridge.ts";
import { MemoryDeadLetterSink } from "../../rule-bridge/dlq.ts";
import { DynamoIngestStore } from "../../../lambdas/adapters/aws/dynamo-ingest-store.ts";
import {
  ingestMessage,
  type AckApplyResult,
  type CommandAckUpdate,
  type IngestOutcome,
  type IngestStore,
} from "../../../lambdas/core/ingest.ts";
import { MemoryIngestStore } from "../../../lambdas/adapters/memory/memory-ingest-store.ts";
import { generateClaimCode, hashClaimCode } from "../../../lambdas/core/claim-code.ts";
import { SimGateway, type EventResult } from "../../sim-gateway/sim-gateway.ts";
import { MqttGatewayTransport } from "../../sim-gateway/transport.ts";
import { dropTable, ensureTable } from "../../table/table.ts";
import { expectedFor, payloadOf, pendingFromDownlink } from "../scenario-harness.ts";

/** Store whose target table is swapped per scenario (the bridge outlives each test). */
class SwitchableStore implements IngestStore {
  inner: IngestStore | undefined;
  /** Delegates; throws if no table is selected (that would be a test bug). */
  private get s(): IngestStore {
    if (this.inner === undefined) throw new Error("no table selected");
    return this.inner;
  }
  getBinding(n: string) {
    return this.s.getBinding(n);
  }
  putHistory(i: Parameters<IngestStore["putHistory"]>[0]) {
    return this.s.putHistory(i);
  }
  patchLatest(ids: { nodeId: string; gatewayId: string }, p: LatestPatch) {
    return this.s.patchLatest(ids, p);
  }
  raiseCmdSeq(n: string, s: number) {
    return this.s.raiseCmdSeq(n, s);
  }
  ackCommand(
    n: string,
    c: string,
    s: number,
    u: CommandAckUpdate,
    t?: readonly CommandType[],
  ): Promise<AckApplyResult> {
    return this.s.ackCommand(n, c, s, u, t);
  }
  patchGatewayStatus(p: GatewayStatusPatch) {
    return this.s.patchGatewayStatus(p);
  }
  putGatewayEvent(i: GatewayEventItem) {
    return this.s.putGatewayEvent(i);
  }
}

const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let db: DynamoDBDocumentClient;
let bridge: RuleBridge;
const store = new SwitchableStore();
const dlq = new MemoryDeadLetterSink();
const outcomes: { topic: string; sha: string; outcome: IngestOutcome }[] = [];

beforeAll(async () => {
  db = localDocClient();
  // Retained gateway status messages arrive right after subscribing and are now STORED
  // (ADR-0010), so they need a store; a throwaway one keeps them out of every scenario
  // (otherwise they fail, retry with backoff and land in a scenario's outcome count).
  store.inner = new MemoryIngestStore();
  bridge = await startRuleBridge({
    identity: "svc.itest",
    store,
    dlq,
    mqtt: { clean: true },
    log: () => undefined,
    onOutcome: (m, outcome) => outcomes.push({ topic: m.topic, sha: sha(m.payload), outcome }),
  });
  await sleep(1_000); // retained status messages arrive on subscribe; not part of any scenario
});

afterAll(async () => {
  await bridge.stop();
});

/** Fresh table with the scenario's META bindings (what provisioning would have written). */
async function prepareTable(bindings: ReadonlyMap<string, string>): Promise<string> {
  const table = `AutoBrewItest${randomBytes(4).toString("hex")}`;
  await ensureTable(db, table);
  const claimCodeHash = await hashClaimCode(generateClaimCode());
  for (const [nodeId, gatewayId] of bindings) {
    await db.send(
      new PutCommand({
        TableName: table,
        Item: {
          ...keys.nodeMeta(nodeId),
          nodeId,
          gatewayId,
          claimCodeHash,
          cmdSeq: 0,
          createdAt: new Date().toISOString(),
          gsi1pk: keys.gatewayIndexPk(gatewayId),
          gsi1sk: `NODE#${nodeId}`,
        },
      }),
    );
  }
  return table;
}

/** All items of one node partition. */
async function partition(table: string, nodeId: string): Promise<Record<string, unknown>[]> {
  const r = await db.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: "pk = :p",
      ExpressionAttributeValues: { ":p": `NODE#${nodeId}` },
    }),
  );
  return (r.Items ?? []) as Record<string, unknown>[];
}

/** Drops fields that legitimately differ between runs (receive times). */
function comparable(item: Record<string, unknown>): Record<string, unknown> {
  const volatile = new Set(["lastSeenAt", "ingestedAt", "claimCodeHash", "createdAt"]);
  return Object.fromEntries(Object.entries(item).filter(([k]) => !volatile.has(k)));
}

/** Plays one scenario through the real stack; returns everything needed for assertions. */
async function playScenario(name: string) {
  const run = runScenario(name, { seed: 1 });
  const table = await prepareTable(run.sim.bindings);
  store.inner = new DynamoIngestStore(db, table);
  outcomes.length = 0;
  dlq.entries.length = 0;
  const model = new MemoryIngestStore(run.sim.bindings);
  const gw = new SimGateway(new MqttGatewayTransport({ protocolVersion: 5 }), run.sim);
  await gw.open();
  const results: { e: SimEvent; r: EventResult }[] = [];
  let reachedBroker = 0;
  for (const e of run.events) {
    const pending = pendingFromDownlink(e);
    if (pending !== null) {
      // The API stores CMD# (pending) before publishing; the scenario's own downlinks were
      // already delivered inside the simulator, so they are recorded, not re-published.
      model.addPendingCommand(pending);
      await db.send(
        new PutCommand({
          TableName: table,
          Item: {
            ...keys.nodeCommand(pending.nodeId, pending.cmdId),
            ...pending,
            status: "pending",
          },
        }),
      );
    }
    const r = await gw.handle(e);
    results.push({ e, r });
    if (r.delivered === true || r.delivered === "lwt") {
      reachedBroker++;
      await ingestMessage({ topic: e.topic, payload: payloadOf(e), receivedAtMs: e.at }, model);
    } else if (r.delivered === false && e.expect === "oversize") {
      // Mosquitto answers a packet over max_packet_size by dropping the connection
      // ("disconnected due to oversize packet"), which is abnormal, so it publishes that
      // gateway's Last Will: one extra (valid, store-neutral) status message for the bridge.
      reachedBroker++;
    }
  }
  await gw.close();
  // Wait for the bridge to finish everything the broker accepted.
  for (let waited = 0; outcomes.length < reachedBroker && waited < 90_000; waited += 200)
    await sleep(200);
  return { run, table, model, results, reachedBroker };
}

const SCENARIOS = [
  "sensor-disconnect-reconnect",
  "gateway-outage-backfill",
  "spoofed-messages",
  "duplicate-and-out-of-order",
  "command-ack",
  "command-reject",
] as const;

describe.each(SCENARIOS)("scenario %s through broker → rule-bridge → DynamoDB Local", (name) => {
  let ctx: Awaited<ReturnType<typeof playScenario>>;

  beforeAll(async () => {
    ctx = await playScenario(name);
  }, 170_000);

  afterAll(async () => {
    await dropTable(db, ctx.table);
  });

  it("the bridge processed every message the broker accepted", () => {
    expect(outcomes.length).toBe(ctx.reachedBroker);
  });

  it("each uplink is refused/dead-lettered/stored exactly as the simulator expects", () => {
    const dlqBySha = new Map<string, string[]>();
    for (const d of dlq.entries)
      dlqBySha.set(d.payloadSha256, [...(dlqBySha.get(d.payloadSha256) ?? []), d.reason]);
    const problems: string[] = [];
    for (const { e, r } of ctx.results) {
      if (e.direction !== "uplink") continue;
      const exp = expectedFor(e, ctx.run.sim.bindings);
      const reasons = dlqBySha.get(sha(payloadOf(e))) ?? [];
      const where = `#${String(e.index)} ${e.topic} [${e.tags.join(",")}]`;
      if (exp.kind === "broker") {
        if (r.delivered !== false || r.reason !== "reason_code_135")
          problems.push(`${where}: expected ACL refusal, got ${JSON.stringify(r)}`);
      } else if (exp.kind === "dlq") {
        const refusedEarlier = r.delivered === false;
        // Defense in depth: the broker may stop these before ingest — oversize by
        // max_packet_size, bad_topic when the extra level also falls outside the ACL.
        if (refusedEarlier && (exp.reason === "oversize" || exp.reason === "bad_topic")) continue;
        if (!reasons.includes(exp.reason))
          problems.push(
            `${where}: expected DLQ ${exp.reason}, got ${JSON.stringify(r)} dlq=${reasons.join("|")}`,
          );
      } else if (r.delivered === false || reasons.length > 0) {
        problems.push(
          `${where}: valid event refused/dead-lettered: ${JSON.stringify(r)} dlq=${reasons.join("|")}`,
        );
      }
    }
    expect(problems).toEqual([]);
  });

  it("DynamoDB items equal the reference model (LATEST, TS#, CMD#)", async () => {
    for (const nodeId of ctx.run.sim.bindings.keys()) {
      const items = await partition(ctx.table, nodeId);
      const latest = items.find((i) => i["sk"] === "LATEST");
      const want = ctx.model.latest.get(nodeId);
      expect(latest === undefined ? undefined : comparable(latest)).toEqual(
        want === undefined ? undefined : comparable(want),
      );
      const ts = items
        .filter((i) => String(i["sk"]).startsWith(keys.historyPrefix))
        .map(comparable);
      const wantTs = [...ctx.model.history.values()]
        .filter((h) => h.nodeId === nodeId)
        .map((h) => comparable(h));
      expect(ts.sort((a, b) => String(a["sk"]).localeCompare(String(b["sk"])))).toEqual(
        wantTs.sort((a, b) => String(a["sk"]).localeCompare(String(b["sk"]))),
      );
      const cmds = items
        .filter((i) => String(i["sk"]).startsWith(keys.commandPrefix))
        .map((c) => [c["cmdId"], c["status"], c["reason"]]);
      const wantCmds = [...ctx.model.commands.values()]
        .filter((c) => c.nodeId === nodeId)
        .map((c) => [c.cmdId, c.status, c.reason]);
      expect(cmds.sort()).toEqual(wantCmds.sort());
    }
  });

  if (name === "gateway-outage-backfill") {
    it("backfill rows keep original timestamps; LATEST is the newest live reading", async () => {
      for (const nodeId of ctx.run.sim.bindings.keys()) {
        const items = await partition(ctx.table, nodeId);
        const rows = items.filter((i) => String(i["sk"]).startsWith("TS#"));
        if (rows.length === 0) continue;
        const backfill = rows.filter((i) => i["src"] === "backfill");
        expect(backfill.length).toBeGreaterThan(0);
        for (const b of backfill) {
          expect(b["sk"]).toBe(`TS#${String(b["ts"])}`);
          expect(Date.parse(String(b["ts"]))).toBeLessThan(Date.parse(String(b["ingestedAt"])));
        }
        const live = rows
          .filter((i) => i["src"] === "live")
          .map((i) => Date.parse(String(i["ts"])));
        expect(items.find((i) => i["sk"] === "LATEST")?.["tsMs"]).toBe(Math.max(...live));
      }
    });
  }

  if (name === "spoofed-messages") {
    it("ACL-refused spoofs reached nothing; stale reading stored without moving LATEST", async () => {
      expect(ctx.results.some(({ e }) => e.expect === "acl_denied")).toBe(true);
      for (const { e } of ctx.results.filter(({ e: ev }) => ev.tags.includes("stale"))) {
        const p = e.payload as { nodeId: string; ts: number };
        const items = await partition(ctx.table, p.nodeId);
        expect(items.some((i) => i["sk"] === keys.nodeHistory(p.nodeId, p.ts).sk)).toBe(true);
        expect(Number(items.find((i) => i["sk"] === "LATEST")?.["tsMs"])).toBeGreaterThan(p.ts);
      }
    });
  }
});
