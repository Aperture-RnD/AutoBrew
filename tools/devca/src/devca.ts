// SPDX-License-Identifier: UNLICENSED
/**
 * Builds (or refreshes) the whole local dev PKI in one idempotent pass. See layout.ts for
 * the on-disk contract and docs/local-dev.md for how each piece is used.
 *
 * Security properties:
 *  - Two separate roots. The MQTT CA authenticates devices and the broker (the AWS IoT CA
 *    role) and is never trusted by browsers. The HTTPS CA is name-constrained to loopback
 *    names/addresses, so even if a developer trusts it system-wide and its key leaks, it
 *    can't be used to impersonate any public site.
 *  - Output is refused anywhere inside the repo except the git-ignored `secrets/` tree,
 *    and inside the repo it is double-checked with `git check-ignore`.
 *  - Keys are P-256, generated and read only by openssl.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { devcaLayout, HEALTHCHECK_IDENTITY, SERVICE_IDENTITIES } from "./layout.ts";
import { createOpenssl, resolveOpenssl } from "./openssl.ts";
import { DEVICE_ID_PATTERN, ensureCa, ensureLeaf, type EnsureResult, type San } from "./pki.ts";

/** Repo root (tools/devca/src → ../../..). */
export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
/** Default output directory. */
export const DEFAULT_OUT = join(REPO_ROOT, "secrets", "devca");
/** Default fleet file (gateway IDs). */
export const DEFAULT_FLEET = join(REPO_ROOT, "cloud", "local", "dev-fleet.json");

/** loopback-only constraint for the HTTPS CA (DNS "localhost" also permits *.localhost). */
export const HTTPS_NAME_CONSTRAINTS =
  "critical, permitted;DNS:localhost, permitted;IP:127.0.0.0/255.0.0.0, " +
  "permitted;IP:0:0:0:0:0:0:0:1/FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF";

/** Options for {@link runDevca}. */
export interface DevcaOptions {
  out: string;
  gateways: string[];
  /** Extra broker SANs, e.g. the LAN IP the ESP32 dials. */
  lanIps: string[];
  extraDns: string[];
  /**
   * Extra `*.localhost` DNS SANs for the HTTPS leaves: the configured host names the local
   * servers' Host allow-list accepts (`AUTOBREW_ALLOWED_HOSTS`). The CA's name constraints
   * would reject anything else anyway; this check just fails earlier with a clear message.
   */
  extraHttpsDns?: string[];
  forceLeaves: boolean;
  rotateCa: boolean;
  log: (line: string) => void;
}

/** Summary of one run (public data only). */
export interface DevcaReport {
  out: string;
  openssl: string;
  results: { name: string; result: EnsureResult }[];
}

/**
 * Refuses an output dir inside the repo unless it is under `secrets/` AND git confirms it
 * is ignored. Outside the repo (e.g. a test temp dir) anything goes.
 */
export function assertSafeOutDir(out: string, repoRoot: string = REPO_ROOT): void {
  const rel = relative(repoRoot, resolve(out));
  const insideRepo = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (!insideRepo) return;
  const top = rel.split(/[\\/]/)[0];
  if (top !== "secrets")
    throw new Error(`refusing to write keys inside the repo outside secrets/: ${out}`);
  try {
    // `git check-ignore -q` exits 0 when the path is ignored, 1 when it is not.
    execFileSync("git", ["-C", repoRoot, "check-ignore", "-q", join(rel, "ca.key")], {
      stdio: "ignore",
    });
  } catch {
    throw new Error(`refusing to write keys: ${out} is not git-ignored (check .gitignore)`);
  }
}

/** Non-loopback, non-link-local IPv4 addresses of this host (candidates for the ESP32). */
export function detectLanIps(): string[] {
  const ips: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254."))
        ips.push(a.address);
    }
  }
  return [...new Set(ips)].sort();
}

/** Reads gateway IDs from the fleet file. */
export function fleetGateways(fleetPath: string): string[] {
  const fleet = JSON.parse(readFileSync(fleetPath, "utf8")) as {
    gateways?: { gatewayId?: unknown }[];
  };
  return (fleet.gateways ?? []).map((g) => {
    if (typeof g.gatewayId !== "string" || !DEVICE_ID_PATTERN.test(g.gatewayId)) {
      throw new Error(`invalid gatewayId in ${fleetPath}: ${String(g.gatewayId)}`);
    }
    return g.gatewayId;
  });
}

/** Broker SANs: loopback + compose service name + Docker host alias + LAN addresses. */
export function brokerSans(lanIps: readonly string[], extraDns: readonly string[]): San[] {
  const dns = ["localhost", "mosquitto", "host.docker.internal", ...extraDns];
  const ips = ["127.0.0.1", "::1", ...lanIps];
  return [
    ...[...new Set(dns)].map((value) => ({ type: "DNS" as const, value })),
    ...[...new Set(ips)].map((value) => ({ type: "IP" as const, value })),
  ];
}

/** SANs of the HTTPS leaves: loopback names/addresses plus configured `*.localhost` names. */
export function httpsSans(extraHttpsDns: readonly string[] = []): San[] {
  for (const d of extraHttpsDns) {
    if (!/^([a-z0-9-]+\.)+localhost$/.test(d))
      throw new Error(`HTTPS SAN must be a *.localhost name: ${d}`);
  }
  return [
    ...[...new Set(["localhost", ...extraHttpsDns])].map((value) => ({
      type: "DNS" as const,
      value,
    })),
    { type: "IP", value: "127.0.0.1" },
    { type: "IP", value: "::1" },
  ];
}

/** Issues/refreshes everything. Idempotent; returns what happened to each cert. */
export function runDevca(opts: DevcaOptions): DevcaReport {
  assertSafeOutDir(opts.out);
  for (const g of opts.gateways)
    if (!DEVICE_ID_PATTERN.test(g)) throw new Error(`invalid gateway ID: ${g}`);
  mkdirSync(opts.out, { recursive: true });
  const L = devcaLayout(opts.out);
  // Empty config file: isolates us from a broken system openssl.cnf.
  const conf = join(opts.out, ".openssl-empty.cnf");
  if (!existsSync(conf)) writeFileSync(conf, "# intentionally empty\n");
  const ossl = createOpenssl(resolveOpenssl(), conf);
  const results: DevcaReport["results"] = [];
  const note = (name: string, result: EnsureResult): void => {
    results.push({ name, result });
    opts.log(
      `${result.action.padEnd(8)} ${name.padEnd(28)} sha256=${result.info.sha256.slice(0, 23)}…`,
    );
  };

  // A rotated CA forces every leaf below it to be re-issued (they stop verifying).
  note(
    "mqtt-ca",
    ensureCa(ossl, { ...L.mqttCa, cn: "AutoBrew Local MQTT CA", rotate: opts.rotateCa }),
  );
  note(
    "https-ca",
    ensureCa(ossl, {
      ...L.httpsCa,
      cn: "AutoBrew Local HTTPS CA",
      nameConstraints: HTTPS_NAME_CONSTRAINTS,
      rotate: opts.rotateCa,
    }),
  );

  const force = opts.forceLeaves;
  mkdirSync(L.mosquitto.dir, { recursive: true });
  note(
    "mosquitto/server",
    ensureLeaf(ossl, {
      ca: L.mqttCa,
      crt: L.mosquitto.crt,
      key: L.mosquitto.key,
      cn: "mosquitto",
      sans: brokerSans(opts.lanIps, opts.extraDns),
      usage: "server",
      force,
      caCopy: L.mosquitto.ca,
    }),
  );
  note(
    `mosquitto/${HEALTHCHECK_IDENTITY}`,
    ensureLeaf(ossl, {
      ca: L.mqttCa,
      crt: L.mosquitto.healthCrt,
      key: L.mosquitto.healthKey,
      cn: HEALTHCHECK_IDENTITY,
      sans: [],
      usage: "client",
      force,
    }),
  );
  for (const id of [...opts.gateways, ...SERVICE_IDENTITIES]) {
    const p = L.identity(id);
    mkdirSync(p.dir, { recursive: true });
    note(
      id,
      ensureLeaf(ossl, {
        ca: L.mqttCa,
        crt: p.crt,
        key: p.key,
        cn: id,
        sans: [],
        usage: "client",
        force,
        caCopy: p.ca,
      }),
    );
  }
  note(
    "https/localhost",
    ensureLeaf(ossl, {
      ca: L.httpsCa,
      crt: L.https.crt,
      key: L.https.key,
      cn: "localhost",
      sans: httpsSans(opts.extraHttpsDns),
      usage: "server",
      force,
    }),
  );
  mkdirSync(L.tlsProxy.dir, { recursive: true });
  note(
    "https/tls-proxy",
    ensureLeaf(ossl, {
      ca: L.httpsCa,
      crt: L.tlsProxy.crt,
      key: L.tlsProxy.key,
      cn: "localhost",
      sans: httpsSans(opts.extraHttpsDns),
      usage: "server",
      force,
    }),
  );

  // Public manifest so other tools can show status without touching key files.
  const manifest = {
    generatedAt: new Date().toISOString(),
    entries: results.map(({ name, result }) => ({
      name,
      file: relative(opts.out, result.path).replaceAll("\\", "/"),
      subjectCn: result.info.subjectCn,
      issuerCn: result.info.issuerCn,
      notAfter: result.info.notAfter.toISOString(),
      sha256: result.info.sha256,
      sans: result.info.sans.map((s) => `${s.type}:${s.value}`),
    })),
  };
  writeFileSync(L.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  return { out: opts.out, openssl: ossl.version(), results };
}

/** How to trust the HTTPS CA locally. Printed, never executed. */
export function trustInstructions(httpsCaCrt: string, mqttCaCrt: string): string {
  return [
    "",
    "Trust the LOCAL HTTPS CA (name-constrained to localhost/127.0.0.0/8/::1) so browsers accept",
    "https://localhost for Vite and the local API. Run ONE of these yourself (current user only):",
    `  Windows : certutil -user -addstore Root "${httpsCaCrt}"`,
    `  macOS   : security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db "${httpsCaCrt}"`,
    `  Linux   : sudo cp "${httpsCaCrt}" /usr/local/share/ca-certificates/autobrew-local-https.crt && sudo update-ca-certificates`,
    "  Firefox : Settings > Privacy & Security > Certificates > View Certificates > Authorities > Import",
    `  Node    : NODE_EXTRA_CA_CERTS="${httpsCaCrt}" (per process)`,
    '  Undo    : certutil -user -delstore Root "AutoBrew Local HTTPS CA"  (Windows)',
    "",
    `Do NOT install the MQTT CA (${mqttCaCrt}) in any OS/browser trust store. Device and`,
    "service code pins it explicitly (TLS `ca` option / ESP-IDF cert bundle).",
    "",
  ].join("\n");
}
