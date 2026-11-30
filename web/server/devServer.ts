/**
 * Node-side helpers for the Vite dev and preview servers (never bundled into the browser).
 *
 * ADR-0011: every local web server is HTTPS-only with the SHARED TLS policy and security
 * headers (cloud/infra/lib/http-security.ts) and a strict Host allow-list. There is no plain
 * HTTP fallback: without the dev certificate the server refuses to start and says how to
 * create it. (The one exception is the mock-backed e2e preview on http://localhost:4173,
 * which has no backend and no credentials: see `e2eMocks` in the shared CSP profiles.)
 *
 * Backends (selected by Vite mode):
 *  - default (`vite`): simulator mocks through MSW (`mock-public/config.json`).
 *  - `local` (`vite --mode local-stack`, `vite build/preview --mode local-stack`): the real local stack:
 *    local API + cognito-local behind its TLS proxy, config generated from
 *    `.docker-data/local-env.json` (written by `npm run local:seed`).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import {
  CSP_PROFILES,
  nodeTlsOptions,
  securityHeaders,
  type CspOptions,
  type NodeTlsPolicyOptions,
} from "../../cloud/infra/lib/http-security.ts";
import {
  LOOPBACK_HOSTNAMES,
  isAllowedHost,
  localHttpsConfig,
  localSecurityHeaders,
} from "../../cloud/local/lib/local-https.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(webRoot, "..");

/** Message shown when the dev certificate is missing (fail closed, ADR-0011). */
export const MISSING_CERT_MESSAGE =
  "HTTPS dev certificate not found. The web dev server is HTTPS-only (ADR-0011) and has no " +
  "plain-HTTP fallback. Run `npm run devca` once (then trust secrets/devca/https-ca/ca.crt, " +
  "see docs/local-dev.md), or point AUTOBREW_DEV_TLS_CERT / AUTOBREW_DEV_TLS_KEY at a " +
  "localhost certificate.";

/** Paths of the dev TLS material (overridable). */
export function devTlsPaths(env: NodeJS.ProcessEnv = process.env): { cert: string; key: string } {
  return {
    cert: env.AUTOBREW_DEV_TLS_CERT ?? path.join(repoRoot, "secrets", "devca", "localhost.crt"),
    key: env.AUTOBREW_DEV_TLS_KEY ?? path.join(repoRoot, "secrets", "devca", "localhost.key"),
  };
}

/** HTTPS server options: the dev certificate + the shared TLS policy. Throws if missing. */
export function devHttpsOptions(
  env: NodeJS.ProcessEnv = process.env,
): NodeTlsPolicyOptions & { cert: Buffer; key: Buffer } {
  const p = devTlsPaths(env);
  if (!existsSync(p.cert) || !existsSync(p.key)) throw new Error(MISSING_CERT_MESSAGE);
  return { cert: readFileSync(p.cert), key: readFileSync(p.key), ...nodeTlsOptions() };
}

/**
 * Extra host names for Vite's own Host check (configured `*.localhost` names, validated in
 * local-https.ts). Vite skips that check when HTTPS is on, so {@link hostAllowListPlugin}
 * enforces the same allow-list as the local API and the TLS proxy.
 */
export function allowedHosts(): string[] {
  return localHttpsConfig().allowedHostnames.filter(
    (h) => !(LOOPBACK_HOSTNAMES as readonly string[]).includes(h),
  );
}

/** Minimal connect-style types (keeps this module free of Vite internals). */
interface Req {
  headers: { host?: string | undefined; ":authority"?: string | string[] | undefined };
}
interface Res {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

/**
 * Strict Host allow-list for the dev and preview servers (DNS-rebinding defense, ADR-0011):
 * localhost, 127.0.0.1, [::1] and configured `*.localhost` names; anything else → 421,
 * before any other middleware (same rule and status as the local API and TLS proxy).
 */
export function hostAllowListMiddleware(): (req: Req, res: Res, next: () => void) => void {
  const allowed = localHttpsConfig().allowedHostnames;
  return (req, res, next) => {
    // HTTP/2 (Vite serves HTTPS over h2) carries the host in :authority instead of Host.
    // Every host value the request carries must be allowed, and there must be one.
    const authority = req.headers[":authority"];
    const names = [req.headers.host, typeof authority === "string" ? authority : undefined];
    const present = names.filter((n) => n !== undefined);
    if (
      !Array.isArray(authority) &&
      present.length > 0 &&
      present.every((n) => isAllowedHost(n, allowed))
    ) {
      next();
      return;
    }
    res.statusCode = 421;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Unknown host.");
  };
}

/** Vite plugin installing {@link hostAllowListMiddleware} first on dev and preview servers. */
export function hostAllowListPlugin(): Plugin {
  return {
    name: "autobrew-host-allow-list",
    configureServer(server) {
      server.middlewares.use(hostAllowListMiddleware());
    },
    configurePreviewServer(server) {
      server.middlewares.use(hostAllowListMiddleware());
    },
  };
}

/** CSP `'sha256-…'` source for an inline script body. */
export function scriptHash(body: string): string {
  return `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
}

/** Security headers for the HMR dev server (shared definition, `devServer` profile). */
export function devServerHeaders(o: {
  preambleCode: string;
  mocks: boolean;
}): Record<string, string> {
  const c = localHttpsConfig();
  const csp: CspOptions = CSP_PROFILES.devServer({
    api: c.apiOrigin,
    cognito: c.cognitoOrigin,
    hmr: `wss://localhost:${String(c.webPort)}`,
    preambleHash: scriptHash(o.preambleCode),
    mocks: o.mocks,
  });
  return securityHeaders(csp);
}

/** Security headers for the built app against the local stack (shared `local` profile). */
export function localPreviewHeaders(): Record<string, string> {
  return localSecurityHeaders();
}

/** Security headers for the mock-backed e2e preview (shared `e2eMocks` profile). */
export function e2eMockHeaders(): Record<string, string> {
  return securityHeaders(CSP_PROFILES.e2eMocks());
}

/** Shape of `.docker-data/local-env.json` this module reads (non-secret). */
interface LocalEnvFile {
  cognito: { endpoint: string; userPoolId: string; clientId: string; issuer: string };
}

/** Where `npm run local:seed` writes the non-secret local identifiers. */
export function localEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(
    env.AUTOBREW_LOCAL_DATA_DIR ?? path.join(repoRoot, ".docker-data"),
    "local-env.json",
  );
}

/**
 * The web runtime config for the local stack: the local API, cognito-local through its TLS
 * proxy with the password flow (cognito-local has no SRP; ADR-0008), MFA off (ADR-0009).
 * Built on every request so a re-seed (new pool/client IDs) needs no restart.
 */
export function localRuntimeConfig(env: NodeJS.ProcessEnv = process.env): unknown {
  const file = localEnvPath(env);
  if (!existsSync(file)) {
    throw new Error(`${file} not found: start the local stack first (npm run local:up)`);
  }
  const local = JSON.parse(readFileSync(file, "utf8")) as LocalEnvFile;
  const c = localHttpsConfig();
  if (new URL(local.cognito.endpoint).origin !== c.cognitoOrigin) {
    throw new Error(`cognito endpoint ${local.cognito.endpoint} is not the local TLS proxy`);
  }
  return {
    apiBaseUrl: `${c.apiOrigin}/v1`,
    auth: {
      provider: "cognito",
      region: "local",
      userPoolId: local.cognito.userPoolId,
      userPoolClientId: local.cognito.clientId,
      userPoolEndpoint: c.cognitoOrigin,
      authFlow: "USER_PASSWORD_AUTH",
    },
    features: { mfa: false },
  };
}
