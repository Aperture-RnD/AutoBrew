#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * `npm run local:sim -- --scenario <name> [--seed 1] [--speed 1] [--duration 2h] [--loop]`
 *
 * Plays a simulator scenario in (scaled) real time against the local broker, one mTLS
 * client per gateway, starting at "now" so dashboards show live data. Commands sent by
 * the local API reach the simulated nodes and are acked. Ctrl+C stops it.
 * `--list` prints the scenario names.
 */
import { parseArgs } from "node:util";
import { SCENARIO_NAMES, createScenario, startRealtime } from "@autobrew/simulator";
import { SimGateway } from "./sim-gateway.ts";
import { MqttGatewayTransport } from "./transport.ts";

/** Parses `90s`, `15m`, `2h`, `1d` (or plain ms). */
function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(s);
  if (m === null) throw new Error(`bad duration: ${s}`);
  const mult = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? "ms"] ?? 1;
  return Number(m[1]) * mult;
}

/** One structured log line. */
const log = (msg: string, fields: Record<string, unknown> = {}): void => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "sim-gateway", msg, ...fields }));
};

/** Entry point. */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      scenario: { type: "string", default: "normal-ale-fermentation" },
      seed: { type: "string", default: "1" },
      speed: { type: "string", default: "1" },
      duration: { type: "string" },
      list: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.list) {
    console.log(SCENARIO_NAMES.join("\n"));
    return;
  }
  const { sim, endMs } = createScenario(values.scenario, {
    seed: Number(values.seed),
    startMs: Date.now(),
    ...(values.duration === undefined ? {} : { durationMs: parseDuration(values.duration) }),
  });
  const gw = new SimGateway(new MqttGatewayTransport({ protocolVersion: 5 }), sim, {
    onCommand: (topic) => {
      log("command received", { topic });
    },
  });
  await gw.open();
  log("playing", {
    scenario: values.scenario,
    speed: Number(values.speed),
    untilIso: new Date(endMs).toISOString(),
  });
  const counts: Record<string, number> = {};
  const rt = startRealtime(sim, {
    speed: Number(values.speed),
    untilMs: endMs,
    onEvent: (e) => {
      void gw.handle(e).then((r) => {
        const key =
          r.delivered === true
            ? "delivered"
            : r.delivered === false
              ? `refused:${r.reason}`
              : r.delivered;
        counts[key] = (counts[key] ?? 0) + 1;
        if (r.delivered === false)
          log("refused", { index: e.index, topic: e.topic, reason: r.reason, expect: e.expect });
      });
    },
    onDone: () => {
      void gw.close().then(() => {
        log("done", { counts });
        process.exit(0);
      });
    },
  });
  process.on("SIGINT", () => {
    rt.stop();
  });
}

main().catch((err: unknown) => {
  log("fatal", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
