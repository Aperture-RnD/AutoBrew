// SPDX-License-Identifier: UNLICENSED
/**
 * Local API server: mounts the SAME router and handlers the per-route Lambdas run
 * (lambdas/core/router.ts) behind a Node HTTPS listener, converting each request into
 * the transport-neutral ApiRequest the API Gateway adapter also produces.
 *
 * HTTPS only with the shared TLS policy (TLS 1.2+, CloudFront TLSv1.2_2021 suites; dev
 * certificate from the ignored secrets/devca/ tree), loopback only, bounded request bodies,
 * a CORS allow-list of exactly the local web origin(s), the shared security headers on
 * every response (what CloudFront adds in production, ADR-0011), and a strict `Host`
 * allow-list (421 otherwise: DNS-rebinding defense).
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { nodeTlsOptions } from "../../infra/lib/http-security.ts";
import {
  MAX_BODY_BYTES,
  fail,
  type ApiRequest,
  type ApiResponse,
} from "../../lambdas/core/http.ts";
import type { ApiDeps } from "../../lambdas/core/ports.ts";
import { handleApiRequest } from "../../lambdas/core/router.ts";
import { isAllowedHost } from "../lib/local-https.ts";

/** Options for {@link createApiServer}. */
export interface ApiServerOptions {
  /** PEM certificate + key (read by the caller from secrets/devca; never logged). */
  tls: { cert: Buffer; key: Buffer };
  /** Exact browser origins allowed by CORS (no wildcards), e.g. `https://localhost:5173`. */
  allowedOrigins: readonly string[];
  /** Host names accepted in the `Host` header (local-https.ts `allowedHostnames`). */
  allowedHosts: readonly string[];
  /** Security headers added to every response (shared definition: `localSecurityHeaders()`). */
  securityHeaders: Readonly<Record<string, string>>;
}

/** Methods and headers the SPA may use cross-origin. */
const CORS_METHODS = "GET, POST, PATCH, DELETE";
const CORS_HEADERS = "authorization, content-type";

/** Reads the body up to MAX_BODY_BYTES (+1 to detect overflow) as UTF-8. */
async function readBody(req: IncomingMessage): Promise<{ body: string | null; tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return { body: null, tooLarge: true };
    chunks.push(chunk);
  }
  return { body: size === 0 ? null : Buffer.concat(chunks).toString("utf8"), tooLarge: false };
}

/** Node request → ApiRequest (lower-case single-valued headers, decoded query). */
function toApiRequest(req: IncomingMessage, body: string | null, requestId: string): ApiRequest {
  const url = new URL(req.url ?? "/", "https://localhost");
  const query: Record<string, string> = {};
  for (const [k, v] of url.searchParams) query[k] = v;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers[k.toLowerCase()] = v;
  }
  return { method: req.method ?? "GET", path: url.pathname, query, headers, body, requestId };
}

/**
 * Writes an ApiResponse with CORS headers (only for an allowed origin) and the shared
 * security headers last, so no handler can override them.
 */
function send(
  res: ServerResponse,
  r: ApiResponse,
  cors: Record<string, string>,
  security: Readonly<Record<string, string>>,
): void {
  res.writeHead(r.status, { ...r.headers, ...cors, ...security });
  res.end(r.body === null ? undefined : JSON.stringify(r.body));
}

/** Creates (but does not start) the HTTPS server. */
export function createApiServer(deps: ApiDeps, opts: ApiServerOptions): Server {
  const allowed = new Set(opts.allowedOrigins);
  const security = opts.securityHeaders;
  if (security["content-security-policy"] === undefined || opts.allowedHosts.length === 0) {
    throw new Error("local API: security headers and a Host allow-list are required");
  }
  // Protocol versions, cipher suites and groups come only from the shared TLS policy.
  return createServer({ ...opts.tls, ...nodeTlsOptions() }, (req, res) => {
    const requestId = randomUUID();
    // DNS rebinding: a page on a hostile domain that re-points its DNS to 127.0.0.1 still
    // sends its own Host. Refuse it before CORS or routing; 421 = "not this server".
    if (!isAllowedHost(req.headers.host, opts.allowedHosts)) {
      req.resume();
      send(
        res,
        { ...fail("forbidden", "Unknown host.", requestId), status: 421 },
        { vary: "Origin" },
        security,
      );
      return;
    }
    const origin = req.headers.origin;
    const cors: Record<string, string> =
      origin !== undefined && allowed.has(origin)
        ? { "access-control-allow-origin": origin, vary: "Origin" }
        : { vary: "Origin" };
    void (async () => {
      if (req.method === "OPTIONS") {
        // Preflight: only for allow-listed origins; never `*`.
        if (cors["access-control-allow-origin"] === undefined) {
          send(res, fail("forbidden", "Origin not allowed.", requestId), cors, security);
          return;
        }
        res.writeHead(204, {
          ...cors,
          "access-control-allow-methods": CORS_METHODS,
          "access-control-allow-headers": CORS_HEADERS,
          "access-control-max-age": "600",
          ...security,
        });
        res.end();
        return;
      }
      const { body, tooLarge } = await readBody(req);
      if (tooLarge) {
        send(
          res,
          fail("payload_too_large", "Request body is too large.", requestId),
          cors,
          security,
        );
        req.destroy();
        return;
      }
      send(res, await handleApiRequest(toApiRequest(req, body, requestId), deps), cors, security);
    })().catch(() => {
      if (!res.headersSent)
        send(res, fail("internal", "Something went wrong.", requestId), cors, security);
      else res.destroy();
    });
  });
}
