/**
 * MSW request handler: the HTTP adapter around the simulator-backed mock API
 * ({@link mockControl}). Shared by the browser worker (dev server / e2e build) and the
 * Node server used by Vitest.
 */
import { http, HttpResponse, delay, type HttpHandler } from "msw";
import type { MockControl } from "../control";

/** Small artificial latency so loading states are visible and races surface. */
export const MOCK_LATENCY_MS = 120;

/** One catch-all handler for every route under `apiBaseUrl` (absolute or path-relative). */
export function createHandlers(
  apiBaseUrl: string,
  control: MockControl,
  latencyMs: number = MOCK_LATENCY_MS,
): HttpHandler[] {
  const base = new URL(apiBaseUrl, globalThis.location.origin);
  const prefix = base.pathname.replace(/\/+$/, "");
  return [
    http.all(`${base.origin}${prefix}/*`, async ({ request }) => {
      if (latencyMs > 0) await delay(latencyMs);
      const url = new URL(request.url);
      let body: unknown = undefined;
      if (["POST", "PATCH", "PUT"].includes(request.method)) {
        body = await request.json().catch(() => undefined);
      }
      const res = control.handle({
        method: request.method,
        path: url.pathname.slice(prefix.length),
        query: Object.fromEntries(url.searchParams),
        body,
        authorization: request.headers.get("authorization"),
      });
      if ("networkError" in res) return HttpResponse.error();
      if (res.body === null || res.status === 204)
        return new HttpResponse(null, { status: res.status });
      return HttpResponse.json(res.body, { status: res.status });
    }),
  ];
}
