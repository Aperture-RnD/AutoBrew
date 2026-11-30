// SPDX-License-Identifier: UNLICENSED
/**
 * Builds mutual-TLS MQTT client options for one local identity (a gateway ID or a
 * `svc.*` service) from the dev PKI in secrets/devca/. The client trusts ONLY the local
 * MQTT CA (never the OS store), verifies the broker hostname, and refuses < TLS 1.2 —
 * the same posture the ESP32 gateway and AWS IoT Core use. Never disable verification.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IClientOptions } from "mqtt";
import { localEnv } from "./env.ts";

/** Paths of one identity's TLS bundle (layout contract: tools/devca/src/layout.ts). */
export function identityPaths(identity: string, devcaDir: string = localEnv.devcaDir) {
  const dir = join(devcaDir, identity.startsWith("svc.") ? "services" : "gateways", identity);
  return {
    dir,
    crt: join(dir, "client.crt"),
    key: join(dir, "client.key"),
    ca: join(dir, "ca.crt"),
  };
}

/** Options for {@link mqttOptionsFor}. */
export interface IdentityOptions {
  devcaDir?: string;
  host?: string;
  port?: number;
  /** MQTT protocol version: 4 = 3.1.1 (what the ESP32 and IoT Core use), 5 = MQTT 5. */
  protocolVersion?: 4 | 5;
  clean?: boolean;
  /** Override TLS server name (default: `localhost`, a SAN of the broker cert). */
  servername?: string;
}

/**
 * mqtt.js options for `identity`. The broker forces clientId = cert CN
 * (use_username_as_clientid), so we send the same value to keep logs unambiguous.
 * Throws with a hint to run `npm run devca` when the bundle is missing.
 */
export function mqttOptionsFor(
  identity: string,
  opts: IdentityOptions = {},
): IClientOptions & { minVersion: "TLSv1.2" } {
  // mqtt.js passes the whole options object to tls.connect(), so Node TLS options such as
  // minVersion apply even though mqtt.js's own type doesn't declare them.
  const p = identityPaths(identity, opts.devcaDir);
  for (const f of [p.crt, p.key, p.ca]) {
    if (!existsSync(f))
      throw new Error(`missing TLS bundle for ${identity} (${f}); run: npm run devca`);
  }
  return {
    protocol: "mqtts",
    host: opts.host ?? localEnv.mqttHost,
    port: opts.port ?? localEnv.mqttPort,
    protocolVersion: opts.protocolVersion ?? 4,
    clientId: identity,
    clean: opts.clean ?? true,
    // Read at runtime by this process only; never logged or copied.
    ca: readFileSync(p.ca),
    cert: readFileSync(p.crt),
    key: readFileSync(p.key),
    rejectUnauthorized: true,
    servername: opts.servername ?? "localhost",
    minVersion: "TLSv1.2",
    reconnectPeriod: 0, // callers that want reconnects use their own backoff (see rule-bridge)
    connectTimeout: 10_000,
  };
}
