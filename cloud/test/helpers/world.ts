// SPDX-License-Identifier: UNLICENSED
/**
 * In-memory "world" for API unit tests: the real router + handlers + ingest core over the
 * in-memory table, a recording publisher, a REAL JWT verifier (generic JWKS verifier with
 * a runtime-generated key), a controllable clock, and device traffic from the simulator.
 * Claim codes are generated at runtime and never written anywhere.
 */
import { randomUUID } from "node:crypto";
import { keys, type NodeMetaItem } from "@autobrew/shared";
import { FLEET_IDS, encodePayload, runScenario } from "@autobrew/simulator";
import { MemoryApiStore } from "../../lambdas/adapters/memory/memory-api-store.ts";
import { MemoryCommandPublisher } from "../../lambdas/adapters/memory/memory-publisher.ts";
import { JwksTokenVerifier } from "../../lambdas/adapters/local/jwks-verifier.ts";
import { DEFAULT_REQUIRED_SCOPE } from "../../lambdas/core/auth-config.ts";
import { generateClaimCode, hashClaimCode } from "../../lambdas/core/claim-code.ts";
import type { ApiResponse } from "../../lambdas/core/http.ts";
import { ingestMessage } from "../../lambdas/core/ingest.ts";
import type { ApiDeps, Logger } from "../../lambdas/core/ports.ts";
import { handleApiRequest } from "../../lambdas/core/router.ts";
import { HmacCursorSigner } from "../../lambdas/core/support.ts";
import { uuidv7 } from "../../lambdas/core/uuid7.ts";
import { accessClaims, createTestIssuer } from "./jwt.ts";

/** World start = real time (token expiry is checked against the real clock). */
export const T0 = Math.floor(Date.now() / 1000) * 1000;
export const GW = FLEET_IDS.gateway;
export const A = FLEET_IDS.nodeA;
export const B = FLEET_IDS.nodeB;
export const C = FLEET_IDS.nodeC;
export const ISSUER = "https://localhost:9229/local_UnitTest";
export const CLIENT_ID = "unittestclient";
export const ALICE = "0a11ce00-0000-4000-8000-000000000001";
export const BOB = "0b0b0000-0000-4000-8000-000000000002";

/** Logger that records every line (assert nothing sensitive was logged). */
export function recordingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const rec =
    (level: string) =>
    (msg: string, f: Record<string, unknown> = {}) => {
      lines.push(JSON.stringify({ level, msg, ...f }));
    };
  return { lines, info: rec("info"), warn: rec("warn"), error: rec("error") };
}

/** Builds a world with nodes A, B, C provisioned on GW and 10 min of simulated traffic. */
export async function createWorld() {
  let now = T0;
  const store = new MemoryApiStore();
  const codes = new Map<string, string>();
  for (const nodeId of [A, B, C]) {
    const code = generateClaimCode();
    codes.set(nodeId, code);
    const meta: NodeMetaItem = {
      ...keys.nodeMeta(nodeId),
      sk: "META",
      nodeId,
      gatewayId: GW,
      claimCodeHash: await hashClaimCode(code),
      cmdSeq: 0,
      createdAt: new Date(T0 - 86_400_000).toISOString(),
      gsi1pk: keys.gatewayIndexPk(GW),
      gsi1sk: `NODE#${nodeId}`,
    };
    store.provision(meta);
  }
  // Device traffic for the last 10 minutes (30 s interval; the outage starts later) through the REAL ingest core.
  const run = runScenario("gateway-outage-backfill", {
    seed: 7,
    startMs: T0 - 600_000,
    durationMs: 600_000,
  });
  for (const e of run.events) {
    if (e.direction !== "uplink" || !e.valid) continue;
    await ingestMessage(
      { topic: e.topic, payload: Buffer.from(encodePayload(e)), receivedAtMs: e.at },
      store,
    );
  }

  const issuer = createTestIssuer();
  const verifier = new JwksTokenVerifier(
    {
      kind: "jwks",
      issuer: ISSUER,
      jwksUri: "https://localhost:9229/local_UnitTest/.well-known/jwks.json",
      clientId: CLIENT_ID,
      requiredScope: DEFAULT_REQUIRED_SCOPE,
    },
    { fetch: () => Promise.reject(new Error("no network in unit tests")) },
  );
  verifier.cacheJwks(issuer.jwks as never);

  const publisher = new MemoryCommandPublisher();
  const log = recordingLogger();
  const signer = new HmacCursorSigner(Buffer.from(randomUUID() + randomUUID()));
  const deps: ApiDeps = {
    store,
    publisher: () => Promise.resolve(publisher),
    verifier,
    cursorSigner: () => Promise.resolve(signer),
    log,
    now: () => now,
    newCmdId: () => uuidv7(now),
    version: "test",
  };

  /** Access token for `sub` (claims overridable). */
  const token = (sub: string, extra: Record<string, unknown> = {}): string =>
    issuer.sign(accessClaims({ iss: ISSUER, sub, clientId: CLIENT_ID }, extra));

  /** Sends one request through the real router. */
  const call = (
    method: string,
    path: string,
    o: {
      as?: string | null;
      token?: string;
      body?: unknown;
      rawBody?: string;
      query?: Record<string, string>;
      headers?: Record<string, string>;
    } = {},
  ): Promise<ApiResponse> => {
    const tok = o.token ?? (o.as === null || o.as === undefined ? undefined : token(o.as));
    const body = o.rawBody ?? (o.body === undefined ? null : JSON.stringify(o.body));
    return handleApiRequest(
      {
        method,
        path,
        query: o.query ?? {},
        headers: {
          ...(tok === undefined ? {} : { authorization: `Bearer ${tok}` }),
          ...(body === null ? {} : { "content-type": "application/json" }),
          ...(o.headers ?? {}),
        },
        body,
        requestId: randomUUID(),
      },
      deps,
    );
  };

  /** Claims a node for `sub` through the API. */
  const claim = async (sub: string, nodeId: string): Promise<ApiResponse> =>
    call("POST", "/v1/nodes/claim", { as: sub, body: { nodeId, claimCode: codes.get(nodeId) } });

  return {
    store,
    publisher,
    log,
    deps,
    codes,
    issuer,
    token,
    call,
    claim,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}
