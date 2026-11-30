// SPDX-License-Identifier: UNLICENSED
/**
 * Transport-neutral HTTP shapes for the API core. The Lambda adapter maps an API Gateway
 * REST proxy event to {@link ApiRequest}; the local API server maps a Node `https`
 * request to the same shape, so both run the identical router and handlers.
 */
import { API_ERROR_STATUS, apiError, type ApiErrorCode } from "@autobrew/shared";

/** Max request body (bytes). The largest valid body (a setRule command) is < 1 KiB. */
export const MAX_BODY_BYTES = 16 * 1024;

/** One API request. Header names are lower-case. */
export interface ApiRequest {
  method: string;
  /** Path as received, e.g. `/v1/nodes/n-1/commands` (the `/v1` base is required). */
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  /** Raw body (UTF-8) or null. */
  body: string | null;
  /** Correlation ID (API Gateway request ID / generated locally). */
  requestId: string;
}

/** One API response. `body` is serialized as JSON unless null (204). */
export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * Headers on every API response: JSON only, never cached (responses are per-user data),
 * no MIME sniffing. Browser-facing security headers (CSP, HSTS, frame options) are added
 * by CloudFront / the local TLS front end (phase 2D-2), not here.
 */
export function baseHeaders(requestId: string): Record<string, string> {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-request-id": requestId,
  };
}

/** JSON success response. */
export function ok(status: number, body: unknown, requestId: string): ApiResponse {
  return { status, headers: baseHeaders(requestId), body: status === 204 ? null : body };
}

/** Uniform error response (shared `ApiError` shape; never internals or stack traces). */
export function fail(
  code: ApiErrorCode,
  message: string,
  requestId: string,
  extra: { details?: { path: string; issue: string }[]; headers?: Record<string, string> } = {},
): ApiResponse {
  return {
    status: API_ERROR_STATUS[code],
    headers: { ...baseHeaders(requestId), ...(extra.headers ?? {}) },
    body: apiError(code, message, requestId, extra.details),
  };
}

/** Thrown by handlers to answer with an error; the router turns it into {@link fail}. */
export class HttpError extends Error {
  readonly code: ApiErrorCode;
  readonly details: { path: string; issue: string }[] | undefined;
  readonly headers: Record<string, string> | undefined;

  /** @param code API error code @param message safe, user-presentable message */
  constructor(
    code: ApiErrorCode,
    message: string,
    extra: { details?: { path: string; issue: string }[]; headers?: Record<string, string> } = {},
  ) {
    super(message);
    this.name = "HttpError";
    this.code = code;
    this.details = extra.details;
    this.headers = extra.headers;
  }
}

/** Converts zod issues into bounded `details` for a 400. */
export function zodDetails(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): { path: string; issue: string }[] {
  return error.issues.slice(0, 20).map((i) => ({
    path: (i.path.map(String).join(".") || "(root)").slice(0, 256),
    issue: i.message.slice(0, 256),
  }));
}

/** Throws a 400 `validation_failed` built from a zod error. */
export function validationError(error: Parameters<typeof zodDetails>[0]): HttpError {
  return new HttpError("validation_failed", "Request failed validation.", {
    details: zodDetails(error),
  });
}

/** The uniform BOLA answer: not owned and nonexistent look exactly the same. */
export function nodeNotFound(): HttpError {
  return new HttpError("not_found", "Node not found.");
}
