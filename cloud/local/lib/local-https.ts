// SPDX-License-Identifier: UNLICENSED
/**
 * Local HTTPS settings shared by every local HTTPS surface (ADR-0011): the local API
 * server, the cognito-local TLS proxy config, the seed (issuer/JWKS URLs) and the web
 * dev/preview servers. Non-secret: ports, origins, host names, and *paths* to the dev
 * certificates (read at runtime, never logged).
 *
 * Every surface is HTTPS-only with the shared TLS policy and security headers
 * (cloud/infra/lib/http-security.ts) and answers only to an allow-listed `Host` header
 * (DNS-rebinding defense: a hostile page on `evil.example` that re-points its DNS at
 * 127.0.0.1 still sends `Host: evil.example`, which is refused).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CSP_PROFILES, securityHeaders, type CspOptions } from "../../infra/lib/http-security.ts";
import { localEnv } from "./env.ts";

/** Reads an env var, falling back to `def`. Empty strings count as unset. */
function env(name: string, def: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? def : v;
}

/** Parses a TCP port or throws (config errors surface at startup). */
function port(name: string, def: number): number {
  const p = Number(env(name, String(def)));
  if (!Number.isInteger(p) || p < 1 || p > 65_535) throw new Error(`${name} is not a TCP port`);
  return p;
}

/** Host port of the cognito-local TLS proxy (docker-compose.yml `tls-proxy`). */
export const COGNITO_PROXY_PORT = 9229;

/** Host names every local surface accepts. */
export const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"] as const;

/**
 * Extra host names must be `*.localhost` (RFC 6761: always loopback). Anything else could
 * not get a certificate from the name-constrained dev HTTPS CA anyway.
 */
const EXTRA_HOST_PATTERN =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.localhost$/;

/** Validates and returns the configured extra host names (comma list). */
export function parseExtraHosts(raw: string): string[] {
  const hosts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  for (const h of hosts) {
    if (!EXTRA_HOST_PATTERN.test(h))
      throw new Error(`AUTOBREW_ALLOWED_HOSTS: ${h} is not a *.localhost name`);
  }
  return hosts;
}

/** Validates a browser origin for CORS (exact https origin, no wildcard, no path). */
export function parseWebOrigins(raw: string): string[] {
  const origins = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const o of origins) {
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      throw new Error(`invalid web origin ${o}`);
    }
    if (
      o === "*" ||
      u.origin !== o ||
      u.protocol !== "https:" ||
      !/^([a-z0-9.-]+|\[[0-9a-f:.]+\])$/.test(u.hostname)
    )
      throw new Error(`web origin must be an exact https:// origin: ${o}`);
  }
  if (origins.length === 0) throw new Error("at least one web origin is required");
  return origins;
}

/** Resolved local HTTPS configuration (read once per process). */
export function localHttpsConfig() {
  const apiPort = port("AUTOBREW_API_PORT", 8443);
  // Fixed: it is part of the token issuer (cloud/local/cognito/config.json IssuerDomain).
  const cognitoPort = COGNITO_PROXY_PORT;
  const webPort = port("AUTOBREW_WEB_PORT", 5173);
  return {
    apiPort,
    cognitoPort,
    webPort,
    /** Local API origin (the SPA calls `${apiOrigin}/v1`). */
    apiOrigin: `https://localhost:${String(apiPort)}`,
    /** cognito-local behind the TLS proxy (also the token issuer's origin). */
    cognitoOrigin: `https://localhost:${String(cognitoPort)}`,
    /** Browser origins allowed by CORS on the API and the cognito proxy. */
    webOrigins: parseWebOrigins(env("AUTOBREW_WEB_ORIGIN", `https://localhost:${String(webPort)}`)),
    /** Host names accepted in the `Host` header (ports are not part of the check). */
    allowedHostnames: [
      ...LOOPBACK_HOSTNAMES,
      ...parseExtraHosts(env("AUTOBREW_ALLOWED_HOSTS", "")),
    ],
  };
}

/** The local CSP profile for these origins (shared definition). */
export function localCspOptions(c = localHttpsConfig()): CspOptions {
  return CSP_PROFILES.local({ api: c.apiOrigin, cognito: c.cognitoOrigin });
}

/** Security headers every local HTTPS surface sends (shared definition, local profile). */
export function localSecurityHeaders(c = localHttpsConfig()): Record<string, string> {
  return securityHeaders(localCspOptions(c));
}

/**
 * Extracts the host name from a `Host` header (`name`, `name:port`, `[v6]`, `[v6]:port`),
 * lower-cased, or null when malformed.
 */
export function hostnameOf(hostHeader: string | undefined): string | null {
  if (hostHeader === undefined || hostHeader.length === 0 || hostHeader.length > 255) return null;
  const h = hostHeader.trim().toLowerCase();
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(h);
  return m?.[1] ?? null;
}

/** True when the `Host` header names an allow-listed host. */
export function isAllowedHost(hostHeader: string | undefined, allowed: readonly string[]): boolean {
  const name = hostnameOf(hostHeader);
  return name !== null && allowed.includes(name);
}

/** Paths of the dev HTTPS material (issued by tools/devca). */
export function devHttpsPaths(devcaDir = localEnv.devcaDir) {
  return {
    /** Name-constrained dev HTTPS root (what clients trust). */
    ca: join(devcaDir, "https-ca", "ca.crt"),
    /** localhost leaf for the API server and the web dev/preview servers. */
    cert: join(devcaDir, "localhost.crt"),
    key: join(devcaDir, "localhost.key"),
    /** The TLS proxy's own leaf (mounted read-only into the proxy container only). */
    proxyDir: join(devcaDir, "tls-proxy"),
  };
}

/** Reads the dev HTTPS root for clients (Node tooling, tests), or explains how to create it. */
export function readDevHttpsCa(devcaDir = localEnv.devcaDir): Buffer {
  const { ca } = devHttpsPaths(devcaDir);
  if (!existsSync(ca)) throw new Error("dev HTTPS CA missing; run: npm run devca");
  return readFileSync(ca);
}
