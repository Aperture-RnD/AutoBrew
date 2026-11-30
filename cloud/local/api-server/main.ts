#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * `npm run local:api` — runs the local API on https://localhost:8443/v1 until Ctrl+C.
 * Needs `npm run local:up` (DynamoDB Local, cognito-local behind its TLS proxy, broker +
 * seed). Commands are published as `svc.api`; acks are stored by `npm run local:bridge`.
 *
 * Env: AUTOBREW_API_PORT (8443), AUTOBREW_WEB_ORIGIN (https://localhost:5173; comma list),
 * AUTOBREW_ALLOWED_HOSTS (extra `*.localhost` names; comma list). See local-https.ts.
 */
import { jsonLogger } from "../../lambdas/core/support.ts";
import { localHttpsConfig, localSecurityHeaders } from "../lib/local-https.ts";
import { createLocalDeps, readLocalTls } from "./config.ts";
import { createApiServer } from "./server.ts";

const log = jsonLogger("local-api");

/** Starts the server and wires shutdown. */
function main(): void {
  const cfg = localHttpsConfig();
  const tls = readLocalTls();
  const { deps, close } = createLocalDeps();
  const server = createApiServer(deps, {
    tls,
    allowedOrigins: cfg.webOrigins,
    allowedHosts: cfg.allowedHostnames,
    securityHeaders: localSecurityHeaders(cfg),
  });
  // Loopback only: the local API is never reachable from the LAN.
  server.listen(cfg.apiPort, "127.0.0.1", () => {
    log.info("local API listening", {
      url: `${cfg.apiOrigin}/v1`,
      origins: cfg.webOrigins,
      hosts: cfg.allowedHostnames,
    });
  });
  const stop = (): void => {
    server.close();
    void close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

try {
  main();
} catch (err) {
  log.error("fatal", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
}
