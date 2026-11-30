// SPDX-License-Identifier: UNLICENSED
/**
 * Cross-language contract: every uplink message the ESP32-S3 gateway firmware produces
 * (built by its PRODUCTION C JSON writers, compiled for the host by
 * `firmware/gateway-esp32s3/test/host/run.mjs --contract`) goes through the real ingest
 * core, in both presence modes, and must be stored — never dead-lettered. A drift between
 * the C writers and the shared zod schemas would otherwise only show up on hardware, as
 * readings silently landing in the DLQ.
 *
 * Needs a host C compiler (gcc, or CC) and ESP-IDF's Unity sources like the gateway host
 * tests; without them the suite is skipped with the reason printed.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MemoryIngestStore } from "../../lambdas/adapters/memory/memory-ingest-store.ts";
import { ingestMessage, type IngestOptions } from "../../lambdas/core/ingest.ts";
import { A, ALICE, createWorld } from "../helpers/world.ts";

/** `rt_cmd_action_t` values (firmware/gateway-esp32s3/components/router/include/router.h). */
const RT_CMD_FORWARD = 1;
const RT_CMD_PAIR = 2;

const RUNNER = fileURLToPath(
  new URL("../../../firmware/gateway-esp32s3/test/host/run.mjs", import.meta.url),
);
const GW = "gw-51a000000001";
const NODE = "n-1a2b3c4d5e6f7081";

/** Builds and runs the C dump; returns its `topic<TAB>json` lines, or the reason it could not. */
function dumpGatewayMessages(): { lines: string[] } | { skip: string } {
  const r = spawnSync(process.execPath, [RUNNER, "--contract"], { encoding: "utf8" });
  if (r.status !== 0) {
    const why = r.stderr.trim().split("\n").slice(-3).join(" | ");
    return { skip: `gateway contract dump unavailable (${why || `exit ${String(r.status)}`})` };
  }
  return { lines: r.stdout.split(/\r?\n/).filter((l) => l.length > 0) };
}

const dump = dumpGatewayMessages();
const lines = "lines" in dump ? dump.lines : [];
if ("skip" in dump) console.warn(dump.skip);

/** A store with the node bound to the gateway and the acked commands pending. */
function boundStore(): MemoryIngestStore {
  const s = new MemoryIngestStore(new Map([[NODE, GW]]));
  s.addPendingCommand({
    cmdId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    nodeId: NODE,
    seq: 4,
    type: "setMode",
  });
  s.addPendingCommand({
    cmdId: "7d444840-9dc0-41a2-b1d3-2f1c7c6e0a11",
    nodeId: NODE,
    seq: 5,
    type: "setMode",
  });
  s.addPendingCommand({
    cmdId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    nodeId: NODE,
    seq: 6,
    type: "startPairing",
  });
  return s;
}

describe.skipIf("skip" in dump)("gateway firmware JSON is accepted by the ingest core", () => {
  it("produces every uplink kind the cloud handles", () => {
    expect(lines.some((l) => l.startsWith("FAIL"))).toBe(false);
    // The kind is whatever follows `gw/<id>/node/<id>/` or `gw/<id>/` (e.g. `cmd/ack`).
    const kinds = lines.map((l) =>
      (l.split("\t")[0] ?? "").replace(/^autobrew\/v1\/gw\/[^/]+\/(?:node\/[^/]+\/)?/, ""),
    );
    expect(new Set(kinds)).toEqual(
      new Set(["telemetry", "state", "cmd/ack", "status", "backfill"]),
    );
  });

  for (const presence of [
    "status",
    "lifecycle",
  ] as const satisfies IngestOptions["gatewayPresence"][]) {
    it(`stores every message (gatewayPresence=${presence})`, async () => {
      const store = boundStore();
      for (const line of lines) {
        const [topic = "", json = ""] = line.split("\t");
        const out = await ingestMessage(
          { topic, payload: Buffer.from(json, "utf8"), receivedAtMs: 1795000000000 + 1500 },
          store,
          { gatewayPresence: presence },
        );
        // The Last Will in lifecycle mode carries no detail, so it may be a no-op there.
        expect(out.result, `${topic}: ${JSON.stringify(out)}`).not.toBe("rejected");
      }
      // The readings really landed: live telemetry in LATEST, backfill rows in history.
      expect(store.latest.size).toBe(1);
      expect(store.history.size).toBeGreaterThanOrEqual(7); // 2 live + 5 backfilled
      expect([...store.commands.values()].map((c) => c.status).sort()).toEqual([
        "applied",
        "applied",
        "rejected",
      ]);
    });
  }
});

/** Routes cloud-built commands through the gateway's production parser (`route` mode). */
function routeOnGateway(input: string): string[] | null {
  const r = spawnSync(process.execPath, [RUNNER, "--contract", "route"], {
    encoding: "utf8",
    input,
  });
  return r.status === 0 ? r.stdout.split(/\r?\n/).filter((l) => l.length > 0) : null;
}

describe.skipIf("skip" in dump)(
  "commands built by the API are accepted by the gateway router",
  () => {
    it("forwards node commands over BLE and executes startPairing itself", async () => {
      const w = await createWorld();
      expect((await w.claim(ALICE, A)).status).toBe(201);
      // Every command type the web app can send, in the shape the API accepts.
      const commands: { body: Record<string, unknown>; action: number }[] = [
        { body: { type: "setMode", mode: "manual" }, action: RT_CMD_FORWARD },
        { body: { type: "setOutput", output: 0, state: "on" }, action: RT_CMD_FORWARD },
        { body: { type: "setMode", mode: "auto" }, action: RT_CMD_FORWARD },
        { body: { type: "identify", durationS: 5 }, action: RT_CMD_FORWARD },
        { body: { type: "requestState" }, action: RT_CMD_FORWARD },
        { body: { type: "setReportInterval", intervalS: 10 }, action: RT_CMD_FORWARD },
        { body: { type: "startPairing", passkey: "000000", windowS: 120 }, action: RT_CMD_PAIR },
      ];
      for (const c of commands) {
        const r = await w.call("POST", `/v1/nodes/${A}/commands`, {
          as: ALICE,
          body: { command: c.body },
        });
        expect(r.status, `${String(c.body.type)}: ${JSON.stringify(r.body)}`).toBe(202);
      }
      expect(w.publisher.published).toHaveLength(commands.length);
      const input = w.publisher.published
        .map((p) => `${p.topic}\t${p.payload}\t${String(w.now() + 1000)}\n`)
        .join("");
      const routed = routeOnGateway(input);
      expect(routed).not.toBeNull();
      commands.forEach((c, i) => {
        const [action = "", frameLen = "", why = ""] = (routed?.[i] ?? "").split("\t");
        const label = `${String(c.body.type)} → action ${action} (${why})`;
        expect(Number(action), label).toBe(c.action);
        // Node commands carry an on-air frame; startPairing never does.
        if (c.action === RT_CMD_FORWARD) expect(Number(frameLen), label).toBeGreaterThan(0);
        else expect(Number(frameLen), label).toBe(0);
      });
    });
  },
);
