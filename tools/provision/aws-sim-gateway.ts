// SPDX-License-Identifier: UNLICENSED
/**
 * Simulated gateway against REAL AWS IoT Core (demo fallback when the hardware is not up):
 *
 *   node tools/provision/aws-sim-gateway.ts --gateway-id gw-<id> --node-id n-<id>
 *       [--interval 10] [--spike-every 120] [--spike-for 40]
 *
 * Connects with the gateway's own IoT certificate from git-ignored `secrets/aws/` (written by
 * `provision gateway`), as client ID = Thing name, and publishes exactly what the ESP32-S3
 * firmware publishes (same JSON as its production writers; see
 * cloud/test/unit/gateway-contract.test.ts): retained online status + Last Will, a `state`
 * report, `telemetry` every interval, and `cmd/ack` for commands from the web app (node
 * commands are applied to the simulated node; `startPairing` is acked by the "gateway").
 *
 * The brew temperature drifts around 19.5 °C and periodically spikes above the 18–22 °C
 * range so the alert rule turns LED 0 on and off — what a real node does on its own.
 *
 * IMPORTANT: only one client may use a gateway's identity at a time; stop this before the
 * real gateway connects. Nothing secret is printed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import mqtt from "mqtt";
import { GatewayId, NodeId } from "@autobrew/shared";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SECRETS = join(REPO_ROOT, "secrets", "aws");

const { values } = parseArgs({
  options: {
    "gateway-id": { type: "string" },
    "node-id": { type: "string" },
    interval: { type: "string", default: "10" },
    "spike-every": { type: "string", default: "120" },
    "spike-for": { type: "string", default: "40" },
  },
  strict: true,
});
const gatewayId = GatewayId.parse(values["gateway-id"]);
const nodeId = NodeId.parse(values["node-id"]);
const intervalS = Number(values.interval);
const spikeEvery = Number(values["spike-every"]);
const spikeFor = Number(values["spike-for"]);

/** One structured log line (IDs and topics only, never payload secrets). */
const log = (msg: string, f: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "aws-sim-gateway", msg, ...f }));

const base = `autobrew/v1/gw/${gatewayId}`;
const nodeTopic = (kind: string) => `${base}/node/${nodeId}/${kind}`;

/** Simulated node state (what the real node keeps). */
const node = {
  seq: 0,
  cmdSeq: 0,
  mode: "auto" as "auto" | "manual",
  leds: ["off", "off"] as ("on" | "off")[],
  ledOn: false, // rule latch with hysteresis
};
const RULE = { low: 18, high: 22, hysteresis: 0.5 };
const start = Date.now();

/** Brew temperature: gentle drift around 19.5 °C with a periodic warm spike to ~23.4 °C. */
function brewTemp(nowMs: number): number {
  const t = (nowMs - start) / 1000;
  const inSpike = spikeEvery > 0 && t % spikeEvery >= spikeEvery - spikeFor;
  const v = 19.5 + 0.4 * Math.sin(t / 90) + (inSpike ? 3.9 : 0) + (Math.random() - 0.5) * 0.06;
  return Math.round(v * 10_000) / 10_000;
}

/** The node's generic "outside" rule with hysteresis, driving LED 0 in auto mode. */
function applyRule(v: number): void {
  if (node.ledOn) {
    if (v > RULE.low + RULE.hysteresis && v < RULE.high - RULE.hysteresis) node.ledOn = false;
  } else if (v < RULE.low || v > RULE.high) node.ledOn = true;
  if (node.mode === "auto") node.leds[0] = node.ledOn ? "on" : "off";
}

const outputs = () => node.leds.map((state, id) => ({ id, kind: "led", state }));

const client = await mqtt.connectAsync({
  protocol: "mqtts",
  host: readFileSync(join(SECRETS, "iot-endpoint.txt"), "utf8")
    .trim()
    .replace(/^mqtts:\/\//, "")
    .replace(/:8883$/, ""),
  port: 8883,
  protocolVersion: 5,
  clientId: gatewayId,
  clean: true,
  ca: readFileSync(join(SECRETS, "AmazonRootCA1.pem")),
  cert: readFileSync(join(SECRETS, gatewayId, "certificate.pem.crt")),
  key: readFileSync(join(SECRETS, gatewayId, "private.pem.key")),
  rejectUnauthorized: true,
  minVersion: "TLSv1.2",
  will: {
    topic: `${base}/status`,
    payload: Buffer.from(JSON.stringify({ v: 1, gatewayId, online: false })),
    qos: 1,
    retain: true,
  },
} as mqtt.IClientOptions);
log("connected to AWS IoT Core", { gatewayId, nodeId });

const pub = (topic: string, body: unknown, retain = false) =>
  client.publishAsync(topic, JSON.stringify(body), { qos: 1, retain });

await pub(
  `${base}/status`,
  { v: 1, gatewayId, online: true, ts: Date.now(), fw: "0.1.0", buffered: 0, nodes: [nodeId] },
  true,
);

/** The node's `state` report (caps + rules), as the firmware sends on connect. */
async function sendState(): Promise<void> {
  await pub(nodeTopic("state"), {
    v: 1,
    gatewayId,
    nodeId,
    ts: Date.now(),
    fw: "0.1.0",
    proto: 1,
    caps: {
      channels: [
        { ch: 0, kind: "temperature", unit: "degC" },
        { ch: 1, kind: "temperature", unit: "degC" },
        { ch: 2, kind: "humidity", unit: "%RH" },
      ],
      outputs: [
        { id: 0, kind: "led" },
        { id: 1, kind: "led" },
      ],
    },
    mode: node.mode,
    outputs: node.mode === "manual" ? outputs() : [],
    rules: [
      {
        output: 0,
        ch: 0,
        trigger: "outside",
        low: RULE.low,
        high: RULE.high,
        hysteresis: RULE.hysteresis,
        enabled: true,
      },
    ],
    faults: [],
    reportIntervalS: intervalS,
    cmdSeq: node.cmdSeq,
  });
}

/** One telemetry message, exactly like the gateway firmware's. */
async function sendTelemetry(): Promise<void> {
  const now = Date.now();
  const brew = brewTemp(now);
  applyRule(brew);
  node.seq += 1;
  await pub(nodeTopic("telemetry"), {
    v: 1,
    gatewayId,
    nodeId,
    seq: node.seq,
    ts: now - 250,
    rxTs: now,
    mode: node.mode,
    channels: [
      { ch: 0, kind: "temperature", unit: "degC", value: brew, status: "ok" },
      { ch: 1, kind: "temperature", unit: "degC", value: 21.45, status: "ok" },
      { ch: 2, kind: "humidity", unit: "%RH", value: 55.3, status: "ok" },
    ],
    outputs: outputs(),
    faults: [],
  });
  log("telemetry", { seq: node.seq, brew, led0: node.leds[0] });
}

client.on("message", (topic, payload) => {
  void (async () => {
    let cmd: {
      cmdId: string;
      seq: number;
      type: string;
      mode?: "auto" | "manual";
      output?: number;
      state?: "on" | "off";
    };
    try {
      cmd = JSON.parse(payload.toString("utf8")) as typeof cmd;
    } catch {
      return;
    }
    log("command", { topic, type: cmd.type, seq: cmd.seq });
    const ack = { v: 1, gatewayId, nodeId, cmdId: cmd.cmdId, seq: cmd.seq, ts: Date.now() };
    if (cmd.type === "startPairing") {
      // Gateway-executed; the simulated node counts as bonded.
      await pub(nodeTopic("cmd/ack"), { ...ack, origin: "gateway", result: "applied" });
      return;
    }
    node.cmdSeq = Math.max(node.cmdSeq, cmd.seq);
    let result: "applied" | "rejected" = "applied";
    let reason: string | undefined;
    if (cmd.type === "setMode" && cmd.mode !== undefined) {
      node.mode = cmd.mode;
      if (node.mode === "auto") node.leds[0] = node.ledOn ? "on" : "off";
    } else if (cmd.type === "setOutput" && cmd.output !== undefined && cmd.state !== undefined) {
      if (node.mode !== "manual") [result, reason] = ["rejected", "wrong_mode"];
      else if (cmd.output > 1) [result, reason] = ["rejected", "unsupported"];
      else node.leds[cmd.output] = cmd.state;
    }
    await pub(nodeTopic("cmd/ack"), {
      ...ack,
      origin: "node",
      result,
      ...(reason === undefined ? {} : { reason }),
      reportedState: { mode: node.mode, outputs: outputs(), rules: [], faults: [] },
    });
    if (cmd.type === "requestState" || cmd.type === "setMode") await sendState();
  })();
});
await client.subscribeAsync(`${base}/node/+/cmd`, { qos: 1 });

await sendState();
await sendTelemetry();
const timer = setInterval(() => void sendTelemetry(), intervalS * 1000);

const stop = async () => {
  clearInterval(timer);
  await pub(`${base}/status`, { v: 1, gatewayId, online: false, ts: Date.now() }, true);
  await client.endAsync();
  log("stopped");
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
