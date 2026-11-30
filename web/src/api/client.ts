/**
 * Minimal, hardened HTTP client for the AutoBrew REST API.
 *
 * Zero Trust toward the API (CLAUDE.md §1.2): every 2xx body is parsed with the `shared/`
 * zod schema for that route and REJECTED if it doesn't match; the UI then shows a safe
 * "couldn't verify this data" state instead of rendering unverified data. Error bodies are
 * parsed with the uniform `ApiError` schema; anything else becomes a generic message, so no
 * server internals reach the user.
 *
 * Transport rules: Bearer access token (never cookies → `credentials: "omit"`), no
 * redirects, no caching, request timeout, and a hard response size cap.
 */
import { ApiError, type ApiErrorCode } from "@autobrew/shared";

/** Anything with zod's `safeParse` (keeps this file independent of the zod instance). */
export interface Schema<T> {
  safeParse(
    data: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: readonly { path: readonly PropertyKey[] }[] } };
}

/** Why a request failed, in terms the UI can act on. */
export type ApiFailure =
  | { readonly kind: "network" }
  | { readonly kind: "timeout" }
  | { readonly kind: "unauthorized" }
  | {
      readonly kind: "http";
      readonly status: number;
      readonly code: ApiErrorCode | null;
      readonly message: string;
      readonly requestId: string | null;
      readonly details: readonly { path: string; issue: string }[];
    }
  /** A 2xx response whose body failed schema validation (malformed or spoofed data). */
  | { readonly kind: "invalid_response"; readonly paths: readonly string[] };

/** Error thrown by the client; `failure` is safe to show (via `describeFailure`). */
export class ApiClientError extends Error {
  override readonly name = "ApiClientError";
  constructor(readonly failure: ApiFailure) {
    super(`API request failed: ${failure.kind}`);
  }
}

export interface ApiClientOptions {
  /** API base including `/v1`, without a trailing slash. */
  readonly baseUrl: string;
  /** Returns a current access token or null (the auth seam refreshes silently). */
  readonly getAccessToken: () => Promise<string | null>;
  /** Called on HTTP 401 so the app can end the session. */
  readonly onUnauthorized: () => void;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface RequestOptions<T> {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Path below the base, already built from validated, encoded segments. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
  /** Schema for the success body; `null` for 204 responses. */
  readonly schema: Schema<T> | null;
  readonly signal?: AbortSignal | undefined;
  /** Per-request timeout override (e.g. the assistant, which waits on an LLM). */
  readonly timeoutMs?: number;
}

/** Largest response body the client will parse (history pages are the biggest, < 1 MB). */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface ApiClient {
  request<T>(opts: RequestOptions<T>): Promise<T>;
}

/** Joins the base URL, path and (defined) query parameters. */
function buildUrl(baseUrl: string, path: string, query?: RequestOptions<unknown>["query"]): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) qs.set(k, v);
  const q = qs.toString();
  return `${baseUrl}${path}${q ? `?${q}` : ""}`;
}

/** Reads a JSON body with a size cap. Returns `undefined` for empty bodies. */
async function readJson(res: Response): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_RESPONSE_BYTES) throw new Error("response too large");
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new Error("response too large");
  if (text.length === 0) return undefined;
  return JSON.parse(text) as unknown;
}

/** Builds an issue-path list for logs/UI without echoing any data values. */
function issuePaths(issues: readonly { path: readonly PropertyKey[] }[]): string[] {
  return issues.slice(0, 10).map((i) => i.path.map(String).join(".") || "(root)");
}

/** Creates an API client bound to a base URL and the auth seam. */
export function createApiClient(opts: ApiClientOptions): ApiClient {
  const fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async request<T>({
      method,
      path,
      query,
      body,
      schema,
      signal,
      timeoutMs: requestTimeoutMs,
    }: RequestOptions<T>): Promise<T> {
      const token = await opts.getAccessToken();
      if (!token) {
        opts.onUnauthorized();
        throw new ApiClientError({ kind: "unauthorized" });
      }

      const timeout = AbortSignal.timeout(requestTimeoutMs ?? timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const headers: Record<string, string> = {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      };
      if (body !== undefined) headers["Content-Type"] = "application/json";

      let res: Response;
      try {
        res = await fetchImpl(buildUrl(opts.baseUrl, path, query), {
          method,
          headers,
          body: body === undefined ? null : JSON.stringify(body),
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: combined,
        });
      } catch (err) {
        if (signal?.aborted) throw err; // caller cancelled (e.g. query unmounted)
        throw new ApiClientError({ kind: timeout.aborted ? "timeout" : "network" });
      }

      if (res.status === 401) {
        opts.onUnauthorized();
        throw new ApiClientError({ kind: "unauthorized" });
      }

      let json: unknown;
      try {
        json = await readJson(res);
      } catch {
        throw new ApiClientError(
          res.ok
            ? { kind: "invalid_response", paths: ["(body)"] }
            : {
                kind: "http",
                status: res.status,
                code: null,
                message: "",
                requestId: null,
                details: [],
              },
        );
      }

      if (!res.ok) {
        const parsed = ApiError.safeParse(json);
        const e = parsed.success ? parsed.data.error : null;
        throw new ApiClientError({
          kind: "http",
          status: res.status,
          code: e?.code ?? null,
          message: e?.message ?? "",
          requestId: e?.requestId ?? null,
          details: e?.details ?? [],
        });
      }

      if (schema === null) return undefined as T;
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        const paths = issuePaths(parsed.error.issues);
        // Structured log with paths only: never the payload (could hold personal data).
        console.warn(
          JSON.stringify({ event: "api_response_rejected", method, route: path, paths }),
        );
        throw new ApiClientError({ kind: "invalid_response", paths });
      }
      return parsed.data;
    },
  };
}
