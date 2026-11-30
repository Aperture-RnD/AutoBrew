// SPDX-License-Identifier: UNLICENSED
/**
 * API router: the ONE place where every request is matched against the shared route
 * table (shared/src/api/routes.ts, which also generates docs/api/openapi.yaml) and passes
 * the same gates, in this order, before a handler runs:
 *
 *   1. route match on method + `/v1` path template (unknown → 404, wrong method → 404)
 *   2. auth (`auth: cognito`): Bearer access token verified per environment (→ 401);
 *      `sub` is taken from the verified token and nowhere else
 *   3. path parameters checked against the shared ID patterns (→ 400)
 *   4. query parameters: rejected entirely on routes that declare none (→ 400)
 *   5. body: size cap (→ 413), `application/json` only (→ 415), strict JSON (→ 400);
 *      a body on a route that takes none → 400
 *   6. ownership (`ownership: node` with a `{nodeId}` path parameter): GetItem
 *      USER#sub/NODE#nodeId; missing → 404 `not_found`, identical to a nonexistent node
 *      (OWASP API1 BOLA)
 *   7. handler; any unexpected error → 500 `internal` with no details (logged by name)
 *
 * `only` restricts a deployment to one operation: each Lambda serves exactly its route,
 * so a misrouted request can't reach code (or IAM rights) of another route.
 */
import { CMD_ID_PATTERN, DEVICE_ID_PATTERN, ROUTES, type RouteSpec } from "@autobrew/shared";
import { HANDLERS } from "./handlers.ts";
import { HttpError, MAX_BODY_BYTES, fail, type ApiRequest, type ApiResponse } from "./http.ts";
import type { ApiDeps, Caller } from "./ports.ts";

/** API base path (shared route paths are relative to it). */
export const API_BASE = "/v1";

/** A compiled route. */
interface CompiledRoute {
  spec: RouteSpec;
  re: RegExp;
  names: string[];
}

/** Compiles `/nodes/{nodeId}` into a regex that captures exactly one path segment. */
function compile(spec: RouteSpec): CompiledRoute {
  const names: string[] = [];
  const src = spec.path.replace(/\{(\w+)\}/g, (_m, n: string) => {
    names.push(n);
    return "([^/]+)";
  });
  return { spec, re: new RegExp(`^${src}$`), names };
}

// Literal routes first so `/nodes/claim` never matches `/nodes/{nodeId}`.
const COMPILED = ROUTES.map(compile).sort(
  (a, b) => a.names.length - b.names.length || b.spec.path.length - a.spec.path.length,
);

/** Patterns for path parameters (anything else is a 400 before any lookup). */
const PARAM_PATTERNS: Record<string, RegExp> = { nodeId: DEVICE_ID_PATTERN, cmdId: CMD_ID_PATTERN };

/** Finds the route for a request; `undefined` = 404. Exported for the contract test. */
export function matchRoute(
  method: string,
  path: string,
): { spec: RouteSpec; params: Record<string, string> } | undefined {
  if (!path.startsWith(`${API_BASE}/`)) return undefined;
  const rel = path.slice(API_BASE.length).replace(/\/+$/, "") || "/";
  const m = method.toLowerCase();
  for (const r of COMPILED) {
    if (r.spec.method !== m) continue;
    const hit = r.re.exec(rel);
    if (hit === null) continue;
    const params: Record<string, string> = {};
    r.names.forEach((n, i) => {
      params[n] = hit[i + 1] ?? "";
    });
    return { spec: r.spec, params };
  }
  return undefined;
}

/** Extracts the bearer token, or null. */
function bearer(headers: Record<string, string>): string | null {
  const h = headers["authorization"];
  if (h === undefined) return null;
  const m = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(h.trim());
  return m?.[1] ?? null;
}

/** Step 5: parses the body for routes that take one. */
function parseBody(spec: RouteSpec, req: ApiRequest): unknown {
  const raw = req.body ?? "";
  if (spec.body === undefined) {
    if (raw.length > 0)
      throw new HttpError("validation_failed", "This endpoint takes no request body.");
    return undefined;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    throw new HttpError("payload_too_large", "Request body is too large.");
  }
  const ct = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (ct !== "application/json")
    throw new HttpError("unsupported_media_type", "Body must be application/json.");
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError("validation_failed", "Request body is not valid JSON.");
  }
}

/** Handles one request end to end. Never throws. */
export async function handleApiRequest(
  req: ApiRequest,
  deps: ApiDeps,
  only?: string,
): Promise<ApiResponse> {
  const rid = req.requestId;
  const started = deps.now();
  let op = "unmatched";
  let res: ApiResponse;
  try {
    // 1. Route.
    const match = matchRoute(req.method, req.path);
    if (match === undefined || (only !== undefined && match.spec.operationId !== only)) {
      throw new HttpError("not_found", "Route not found.");
    }
    const { spec, params } = match;
    op = spec.operationId;
    const handler = HANDLERS[spec.operationId];
    if (handler === undefined) throw new Error(`no handler for ${spec.operationId}`);

    // 2. Authentication first: unauthenticated callers learn nothing about validation.
    let caller: Caller | null = null;
    if (spec.auth === "cognito") {
      const token = bearer(req.headers);
      if (token === null) throw unauthorized();
      try {
        caller = await deps.verifier.verifyAccessToken(token);
      } catch {
        throw unauthorized(); // never echo why: no oracle for token forgers
      }
    }

    // 3. Path parameters.
    for (const [name, value] of Object.entries(params)) {
      const re = PARAM_PATTERNS[name];
      if (re === undefined || !re.test(value)) {
        throw new HttpError("validation_failed", "Request failed validation.", {
          details: [{ path: name, issue: `invalid ${name}` }],
        });
      }
    }
    // 4. Query parameters.
    if (spec.query === undefined && Object.keys(req.query).length > 0) {
      throw new HttpError("validation_failed", "This endpoint takes no query parameters.");
    }
    // 5. Body.
    const body = parseBody(spec, req);

    // 6. Ownership (BOLA). `sub` comes only from the verified token.
    let owner = null;
    if (spec.ownership === "node" && params["nodeId"] !== undefined) {
      if (caller === null) throw new Error("ownership route without auth");
      owner = await deps.store.getOwnership(caller.sub, params["nodeId"]);
      if (owner === null) throw new HttpError("not_found", "Node not found.");
    }

    // 7. Handler.
    res = await handler({ deps, req, caller, params, body, owner });
  } catch (err) {
    if (err instanceof HttpError) {
      res = fail(err.code, err.message, rid, {
        ...(err.details === undefined ? {} : { details: err.details }),
        ...(err.headers === undefined ? {} : { headers: err.headers }),
      });
    } else {
      // Unexpected: log the error NAME only (messages can contain data), answer generically.
      deps.log.error("unhandled error", { op, requestId: rid, error: (err as Error).name });
      res = fail("internal", "Something went wrong. Try again later.", rid);
    }
  }
  // Access log without bodies, tokens or query values (they can carry cursors).
  deps.log.info("request", {
    op,
    requestId: rid,
    method: req.method,
    status: res.status,
    ms: deps.now() - started,
  });
  return res;
}

/** 401 with the RFC 6750 challenge header. */
function unauthorized(): HttpError {
  return new HttpError(
    "unauthorized",
    "Sign in again: the access token is missing, expired or invalid.",
    {
      headers: { "www-authenticate": 'Bearer realm="autobrew"' },
    },
  );
}
