// SPDX-License-Identifier: UNLICENSED
/**
 * OpenAPI ↔ implementation contract: the published docs/api/openapi.yaml, the shared
 * route table and the router/handlers describe exactly the same API, and every route
 * enforces what the spec says (auth → 401 without a token; ownership → 404 for a node
 * the caller doesn't own).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROUTES } from "@autobrew/shared";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../local/lib/env.ts";
import { HANDLERS } from "../../lambdas/core/handlers.ts";
import { API_BASE, matchRoute } from "../../lambdas/core/router.ts";
import { A, ALICE, BOB, createWorld } from "../helpers/world.ts";

const doc = parse(readFileSync(join(REPO_ROOT, "docs", "api", "openapi.yaml"), "utf8")) as {
  paths: Record<
    string,
    Record<string, { operationId: string; security: unknown[]; "x-autobrew-ownership": string }>
  >;
};

/** Concrete example path for a template. */
const concrete = (p: string, nodeId = A) =>
  `${API_BASE}${p.replace("{nodeId}", nodeId).replace("{cmdId}", "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b")}`;

describe("OpenAPI document = route table = implementation", () => {
  const specOps = Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.entries(item).map(([method, op]) => ({ path, method, ...op })),
  );

  it("documents exactly the implemented operations", () => {
    expect(specOps.map((o) => o.operationId).sort()).toEqual(
      ROUTES.map((r) => r.operationId).sort(),
    );
    expect(Object.keys(HANDLERS).sort()).toEqual(ROUTES.map((r) => r.operationId).sort());
  });

  it("every documented path + method is routed to its operation", () => {
    for (const o of specOps) {
      expect(
        matchRoute(o.method, concrete(o.path))?.spec.operationId,
        `${o.method} ${o.path}`,
      ).toBe(o.operationId);
    }
  });

  it("security and ownership flags match the route table", () => {
    for (const r of ROUTES) {
      const op = doc.paths[r.path]?.[r.method];
      expect(op?.security.length ?? -1, r.operationId).toBe(r.auth === "cognito" ? 1 : 0);
      expect(op?.["x-autobrew-ownership"]).toBe(r.ownership);
    }
  });

  it("every authenticated route answers 401 without a token", async () => {
    const w = await createWorld();
    for (const r of ROUTES.filter((x) => x.auth === "cognito")) {
      const res = await w.call(
        r.method.toUpperCase(),
        concrete(r.path),
        r.body ? { body: {} } : {},
      );
      expect(res.status, r.operationId).toBe(401);
    }
    expect((await w.call("GET", `${API_BASE}/health`)).status).toBe(200);
  });

  it("every node-scoped route answers 404 for a node the caller does not own", async () => {
    const w = await createWorld();
    expect((await w.claim(ALICE, A)).status).toBe(201);
    const bodies: Record<string, unknown> = {
      updateNodeSettings: { displayName: "x" },
      sendCommand: { command: { type: "requestState" } },
    };
    const query: Record<string, Record<string, string>> = {
      getNodeHistory: {
        from: new Date(Date.now() - 60_000).toISOString(),
        to: new Date().toISOString(),
      },
    };
    for (const r of ROUTES.filter((x) => x.ownership === "node" && x.path.includes("{nodeId}"))) {
      const res = await w.call(r.method.toUpperCase(), concrete(r.path), {
        as: BOB,
        ...(bodies[r.operationId] === undefined ? {} : { body: bodies[r.operationId] }),
        ...(query[r.operationId] === undefined ? {} : { query: query[r.operationId] }),
      });
      expect(res.status, r.operationId).toBe(404);
    }
  });
});
