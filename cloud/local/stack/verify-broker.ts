#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * `npm run local:verify-broker` — the brief's broker checks with the real `mosquitto_pub`
 * client (run in a throwaway container from the same pinned image, on the compose
 * network, with ONE gateway's bundle mounted read-only):
 *
 *   1. no client certificate          → TLS handshake refused
 *   2. gateway A → gateway B's topic   → PUBACK "not authorized" (MQTT 5)
 *   3. gateway A → its own topic       → PUBACK success
 *   4. gateway A → a `cmd` topic       → not authorized (only the cloud publishes commands)
 *   5. TLS 1.1                         → handshake refused
 *   6. plain port 1883 on the host     → nothing listening
 *
 * Prints PASS/FAIL per check; exits 1 if any check fails. Prints no key material.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { FLEET_IDS } from "@autobrew/simulator";
import { REPO_ROOT, localEnv } from "../lib/env.ts";

const GW_A = FLEET_IDS.gateway;
const GW_B = FLEET_IDS.rogueGateway;
const bundle = join(localEnv.devcaDir, "gateways", GW_A);

/** Runs mosquitto_pub in a one-off container; returns combined output and exit code. */
function pub(args: string[]): { out: string; code: number } {
  const r = spawnSync(
    "docker",
    [
      "compose",
      "-f",
      join(REPO_ROOT, "docker-compose.yml"),
      "run",
      "--rm",
      "--no-deps",
      "-T",
      "-v",
      `${bundle}:/gw:ro`,
      "--entrypoint",
      "mosquitto_pub",
      "mosquitto",
      "-h",
      "mosquitto",
      "-p",
      "8883",
      "--cafile",
      "/gw/ca.crt",
      "-d",
      ...args,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  return { out: `${r.stdout}${r.stderr}`, code: r.status ?? 1 };
}

const asGw = ["--cert", "/gw/client.crt", "--key", "/gw/client.key"];
const status = (gw: string): string[] => [
  "-t",
  `autobrew/v1/gw/${gw}/status`,
  "-m",
  JSON.stringify({ v: 1, gatewayId: gw, online: true }),
];
let failed = 0;

/** Records one check. */
function check(name: string, ok: boolean, evidence: string): void {
  if (!ok) failed++;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}\n      ${evidence.trim().split(/\r?\n/).slice(-2).join(" | ")}`,
  );
}

const noCert = pub(["-q", "1", ...status(GW_A)]);
check("no client cert is rejected", noCert.code !== 0 && !/PUBACK/.test(noCert.out), noCert.out);

const cross = pub([...asGw, "-V", "mqttv5", "-q", "1", ...status(GW_B)]);
check(
  `${GW_A} cannot publish to ${GW_B}'s topics`,
  /not authori[sz]ed/i.test(cross.out),
  cross.out,
);

const own = pub([...asGw, "-V", "mqttv5", "-q", "1", ...status(GW_A)]);
check(
  `${GW_A} can publish to its own status topic`,
  own.code === 0 && /PUBACK/.test(own.out) && !/not authori/i.test(own.out),
  own.out,
);

const cmd = pub([
  ...asGw,
  "-V",
  "mqttv5",
  "-q",
  "1",
  "-t",
  `autobrew/v1/gw/${GW_A}/node/${FLEET_IDS.nodeA}/cmd`,
  "-m",
  "{}",
]);
check("a gateway cannot publish commands", /not authori[sz]ed/i.test(cmd.out), cmd.out);

// mosquitto_pub's --tls-version is only a floor, so pin the client to exactly TLS 1.1 with
// Node instead (SECLEVEL=0 so the CLIENT is willing; the server must answer with a
// protocol_version alert). Server verification stays on (pinned to the MQTT CA).
const tls11 = await new Promise<string>((resolve) => {
  const s = tlsConnect({
    host: localEnv.mqttHost,
    port: localEnv.mqttPort,
    servername: "localhost",
    ca: readFileSync(join(bundle, "ca.crt")),
    minVersion: "TLSv1.1",
    maxVersion: "TLSv1.1",
    ciphers: "DEFAULT@SECLEVEL=0",
    rejectUnauthorized: true,
  });
  s.on("secureConnect", () => {
    s.destroy();
    resolve("HANDSHAKE_OK");
  });
  s.on("error", (e: NodeJS.ErrnoException) => {
    resolve(e.code ?? e.message);
  });
});
check("TLS 1.1 is refused by the broker", tls11 === "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", tls11);

const plain = await new Promise<string>((resolve) => {
  const s = connect(1883, "127.0.0.1");
  s.on("connect", () => {
    s.destroy();
    resolve("OPEN");
  });
  s.on("error", (e: NodeJS.ErrnoException) => {
    resolve(e.code ?? "error");
  });
});
check("plain MQTT 1883 is not listening", plain !== "OPEN", plain);

process.exit(failed === 0 ? 0 : 1);
