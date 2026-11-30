import { NodeList } from "@autobrew/shared";
import { describe, expect, it, vi } from "vitest";
import { ApiClientError, createApiClient } from "./client";
import { describeError } from "./describeError";

/** Builds a client over a fake fetch returning `status` + `body`. */
function clientFor(status: number, body: unknown, token: string | null = "t0k") {
  const onUnauthorized = vi.fn();
  const fetchImpl = vi.fn(() =>
    Promise.resolve(new Response(body === undefined ? null : JSON.stringify(body), { status })),
  );
  const client = createApiClient({
    baseUrl: "https://api.test/v1",
    getAccessToken: () => Promise.resolve(token),
    onUnauthorized,
    fetchImpl: fetchImpl,
  });
  return { client, onUnauthorized, fetchImpl };
}

describe("api client", () => {
  it("sends a bearer token, no cookies, and no redirects", async () => {
    const { client, fetchImpl } = clientFor(200, { items: [] });
    await client.request({ method: "GET", path: "/nodes", schema: NodeList });
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer t0k");
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
  });

  it("rejects a 2xx body that fails the shared schema (spoofed/malformed data)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { client } = clientFor(200, { items: [{ nodeId: "n-1", heaterOn: true }] });
    const err = await client
      .request({ method: "GET", path: "/nodes", schema: NodeList })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect((err as ApiClientError).failure.kind).toBe("invalid_response");
    expect(describeError(err).title).toMatch(/couldn't verify/i);
    // The log line names paths only, never payload values.
    expect(warn.mock.calls.flat().join(" ")).not.toContain('heaterOn":true');
  });

  it("ends the session on 401", async () => {
    const { client, onUnauthorized } = clientFor(401, {
      error: { code: "unauthorized", message: "no", requestId: "r1" },
    });
    await expect(
      client.request({ method: "GET", path: "/nodes", schema: NodeList }),
    ).rejects.toBeInstanceOf(ApiClientError);
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it("does not call the API without a token", async () => {
    const { client, fetchImpl, onUnauthorized } = clientFor(200, { items: [] }, null);
    await expect(
      client.request({ method: "GET", path: "/nodes", schema: NodeList }),
    ).rejects.toBeInstanceOf(ApiClientError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it("maps the uniform error shape and ignores non-conforming error bodies", async () => {
    const ok = clientFor(503, {
      error: { code: "service_unavailable", message: "Down for maintenance.", requestId: "r9" },
    });
    const e1 = await ok.client
      .request({ method: "GET", path: "/nodes", schema: NodeList })
      .catch((e: unknown) => e);
    expect(describeError(e1)).toMatchObject({
      message: "Down for maintenance.",
      retryable: true,
      requestId: "r9",
    });

    const weird = clientFor(500, { stack: "Error at handler.js:12" });
    const e2 = await weird.client
      .request({ method: "GET", path: "/nodes", schema: NodeList })
      .catch((e: unknown) => e);
    expect(describeError(e2).message).not.toContain("handler.js");
  });

  it("reports network failures as such", async () => {
    const client = createApiClient({
      baseUrl: "https://api.test/v1",
      getAccessToken: () => Promise.resolve("t"),
      onUnauthorized: () => undefined,
      fetchImpl: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    const err = await client
      .request({ method: "GET", path: "/nodes", schema: NodeList })
      .catch((e: unknown) => e);
    expect((err as ApiClientError).failure.kind).toBe("network");
  });
});
