#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * `npm run devca -- [options]` — create/refresh the local dev PKI in secrets/devca/.
 *
 *   --gateway <id>    add a gateway client cert (repeatable; default: every gateway in the fleet file)
 *   --fleet <path>    fleet file (default cloud/local/dev-fleet.json, or $AUTOBREW_FLEET)
 *   --lan-ip <ip>     broker SAN for the ESP32 to dial (repeatable; default: detected IPv4s)
 *   --no-lan          don't add detected LAN IPs (loopback only)
 *   --dns <name>      extra broker DNS SAN (repeatable)
 *   env AUTOBREW_ALLOWED_HOSTS: extra `*.localhost` names for the HTTPS leaves (comma list)
 *   --out <dir>       output dir (default secrets/devca; must be git-ignored inside the repo)
 *   --force           re-issue every leaf cert (keeps CAs and keys)
 *   --rotate-ca       replace both CAs (re-issues everything; re-flash hardware afterwards)
 *   --quiet           no trust instructions
 */
import { parseArgs } from "node:util";
import {
  DEFAULT_FLEET,
  DEFAULT_OUT,
  detectLanIps,
  fleetGateways,
  runDevca,
  trustInstructions,
} from "./devca.ts";
import { devcaLayout } from "./layout.ts";

/** Entry point. Exits non-zero with a one-line reason on failure. */
function main(): void {
  const { values } = parseArgs({
    options: {
      gateway: { type: "string", multiple: true, default: [] },
      fleet: { type: "string" },
      "lan-ip": { type: "string", multiple: true, default: [] },
      "no-lan": { type: "boolean", default: false },
      dns: { type: "string", multiple: true, default: [] },
      out: { type: "string" },
      force: { type: "boolean", default: false },
      "rotate-ca": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
    },
    strict: true,
  });
  const fleet = values.fleet ?? process.env["AUTOBREW_FLEET"] ?? DEFAULT_FLEET;
  const gateways = [...new Set([...fleetGateways(fleet), ...values.gateway])];
  const lanIps = values["no-lan"]
    ? values["lan-ip"]
    : [...new Set([...detectLanIps(), ...values["lan-ip"]])];
  const out = values.out ?? process.env["AUTOBREW_DEVCA_DIR"] ?? DEFAULT_OUT;
  const report = runDevca({
    out,
    gateways,
    lanIps,
    extraDns: values.dns,
    // Same names the local servers' Host allow-list accepts (cloud/local/lib/local-https.ts).
    extraHttpsDns: (process.env["AUTOBREW_ALLOWED_HOSTS"] ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0),
    forceLeaves: values.force,
    rotateCa: values["rotate-ca"],
    log: (l) => {
      console.log(l);
    },
  });
  console.log(`\n${report.openssl}; output: ${report.out}`);
  console.log(`broker SAN IPs: 127.0.0.1, ::1${lanIps.length > 0 ? `, ${lanIps.join(", ")}` : ""}`);
  if (!values.quiet) {
    const L = devcaLayout(out);
    console.log(trustInstructions(L.httpsCa.crt, L.mqttCa.crt));
  }
}

try {
  main();
} catch (err) {
  console.error(`devca: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
