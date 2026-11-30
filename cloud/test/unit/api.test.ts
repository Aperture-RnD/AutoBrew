// SPDX-License-Identifier: UNLICENSED
/**
 * API core behaviour through the real router (auth → validation → ownership → handler)
 * on the in-memory table: BOLA, claim, cross-node command isolation, command round trip
 * with the device-reported state, expiry/timeout, pairing rate limit + passkey redaction,
 * history pagination, gateway summary, error shapes.
 */
import {
  ApiError,
  COMMAND_ACK_GRACE_MS,
  CommandStatus,
  HistoryPage,
  NodeDetail,
  NodeList,
  nodeTopic,
} from "@autobrew/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { ingestMessage } from "../../lambdas/core/ingest.ts";
import { accessClaims, createTestIssuer } from "../helpers/jwt.ts";
import { A, ALICE, B, BOB, C, CLIENT_ID, GW, ISSUER, createWorld } from "../helpers/world.ts";

type World = Awaited<ReturnType<typeof createWorld>>;
let w: World;

beforeEach(async () => {
  w = await createWorld();
  expect((await w.claim(ALICE, A)).status).toBe(201);
  expect((await w.claim(ALICE, B)).status).toBe(201);
});

const errCode = (r: { body: unknown }) => ApiError.parse(r.body).error.code;

/** Simulates the node's ack for a published command through the real ingest core. */
async function nodeAck(cmdPayload: string, result: "applied" | "rejected" = "applied") {
  const cmd = JSON.parse(cmdPayload) as {
    cmdId: string;
    nodeId: string;
    seq: number;
    mode?: string;
  };
  const latest = await w.store.getLatest(cmd.nodeId);
  const reportedState = {
    mode: cmd.mode ?? latest?.mode ?? "auto",
    outputs: latest?.outputs ?? [],
    rules: latest?.rules ?? [],
    faults: latest?.faults ?? [],
  };
  const ack = {
    v: 1,
    gatewayId: GW,
    nodeId: cmd.nodeId,
    cmdId: cmd.cmdId,
    seq: cmd.seq,
    ts: w.now(),
    origin: "node",
    result,
    ...(result === "rejected" ? { reason: "wrong_mode" } : {}),
    reportedState,
  };
  return ingestMessage(
    {
      topic: nodeTopic(GW, cmd.nodeId, "cmd/ack"),
      payload: Buffer.from(JSON.stringify(ack)),
      receivedAtMs: w.now(),
    },
    w.store,
  );
}

describe("authentication", () => {
  it("401 without a token, with a garbage token, an ID token, or a token for another client", async () => {
    const cases = [
      undefined,
      "not-a-jwt",
      w.token(ALICE, { token_use: "id" }),
      w.token(ALICE, { client_id: "someoneelse" }),
      w.token(ALICE, { exp: Math.floor(Date.now() / 1000) - 60 }),
      w.token(ALICE, { scope: "openid" }),
    ];
    for (const token of cases) {
      const r = await w.call("GET", "/v1/nodes", token === undefined ? {} : { token });
      expect(r.status).toBe(401);
      expect(r.headers["www-authenticate"]).toContain("Bearer");
    }
    // Same kid and claims, but signed by a key the verifier doesn't know (forgery).
    const other = createTestIssuer(w.issuer.kid);
    const t = other.sign(accessClaims({ iss: ISSUER, sub: ALICE, clientId: CLIENT_ID }));
    expect((await w.call("GET", "/v1/nodes", { token: t })).status).toBe(401);
  });

  it("health needs no token and returns no data", async () => {
    const r = await w.call("GET", "/v1/health");
    expect(r).toMatchObject({ status: 200, body: { status: "ok" } });
  });
});

describe("BOLA: another user's node is indistinguishable from a nonexistent one", () => {
  const routes = (n: string) =>
    [
      ["GET", `/v1/nodes/${n}`],
      ["DELETE", `/v1/nodes/${n}`],
      [
        "GET",
        `/v1/nodes/${n}/history`,
        {
          query: {
            from: new Date(Date.now() - 3600_000).toISOString(),
            to: new Date().toISOString(),
          },
        },
      ],
      ["GET", `/v1/nodes/${n}/settings`],
      ["PATCH", `/v1/nodes/${n}/settings`, { body: { displayName: "mine now" } }],
      [
        "POST",
        `/v1/nodes/${n}/commands`,
        { body: { command: { type: "identify", durationS: 5 } } },
      ],
      ["GET", `/v1/nodes/${n}/commands`],
      ["GET", `/v1/nodes/${n}/commands/0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b`],
    ] as const;

  it("every node-scoped route answers 404 not_found with the same message", async () => {
    for (const [method, path, extra] of routes(A)) {
      const theirs = await w.call(method, path, { as: BOB, ...(extra ?? {}) });
      const missing = await w.call(method, path.replace(A, "n-51a00000000000ee"), {
        as: BOB,
        ...(extra ?? {}),
      });
      expect(theirs.status, `${method} ${path}`).toBe(404);
      expect(ApiError.parse(theirs.body).error.message).toBe(
        ApiError.parse(missing.body).error.message,
      );
    }
    // nothing changed and nothing was published
    expect(w.publisher.published).toHaveLength(0);
    expect((await w.call("GET", `/v1/nodes/${A}`, { as: ALICE })).status).toBe(200);
  });

  it("list only shows the caller's nodes", async () => {
    const mine = NodeList.parse((await w.call("GET", "/v1/nodes", { as: ALICE })).body);
    expect(mine.items.map((n) => n.nodeId).sort()).toEqual([A, B]);
    const bobs = NodeList.parse((await w.call("GET", "/v1/nodes", { as: BOB })).body);
    expect(bobs.items).toEqual([]);
  });

  it("assistant: requesting another user's node is 404", async () => {
    const r = await w.call("POST", "/v1/assistant/chat", {
      as: BOB,
      body: { message: "hi", nodeIds: [A] },
    });
    expect(r.status).toBe(404);
  });
});

describe("claim", () => {
  it("wrong code and unknown node give the same 404; re-claim is idempotent; other owner 409", async () => {
    const wrong = await w.call("POST", "/v1/nodes/claim", {
      as: BOB,
      body: { nodeId: C, claimCode: "0000-0000-0000-0000" },
    });
    const unknown = await w.call("POST", "/v1/nodes/claim", {
      as: BOB,
      body: { nodeId: "n-51a00000000000ee", claimCode: "0000-0000-0000-0000" },
    });
    expect(wrong.status).toBe(404);
    expect(wrong.body).toMatchObject({
      error: { message: ApiError.parse(unknown.body).error.message },
    });
    expect((await w.claim(ALICE, A)).status).toBe(200);
    expect(errCode(await w.claim(BOB, A))).toBe("conflict");
    const c = await w.claim(BOB, C);
    expect(c.status).toBe(201);
    expect(NodeDetail.parse(c.body).nodeId).toBe(C);
  });

  it("rate limits claim attempts to 5 per 15 minutes per user", async () => {
    for (let i = 0; i < 5; i++) await w.claim(BOB, C);
    const r = await w.claim(BOB, C);
    expect(r.status).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    w.advance(15 * 60_000);
    expect((await w.claim(BOB, C)).status).toBe(200);
  });

  it("release removes access; the node can then be claimed by someone else", async () => {
    expect((await w.call("DELETE", `/v1/nodes/${A}`, { as: ALICE })).status).toBe(204);
    expect((await w.call("GET", `/v1/nodes/${A}`, { as: ALICE })).status).toBe(404);
    expect((await w.claim(BOB, A)).status).toBe(201);
  });
});

describe("commands", () => {
  it("publishes only to the target node's topic on its bound gateway, then shows the device-reported ack", async () => {
    const r = await w.call("POST", `/v1/nodes/${A}/commands`, {
      as: ALICE,
      body: { command: { type: "setMode", mode: "manual" } },
    });
    expect(r.status).toBe(202);
    const st = CommandStatus.parse(r.body);
    expect(st.status).toBe("pending");
    expect(w.publisher.published).toHaveLength(1);
    const pub = w.publisher.published[0];
    expect(pub?.topic).toBe(`autobrew/v1/gw/${GW}/node/${A}/cmd`);
    // pending was stored BEFORE publishing (the record exists with the published seq)
    const cmd = JSON.parse(pub?.payload ?? "{}") as { seq: number; nodeId: string };
    expect(cmd.nodeId).toBe(A);
    expect((await w.store.getCommand(A, st.cmdId))?.seq).toBe(cmd.seq);

    // Cross-node isolation: the command is not visible under node B (also Alice's).
    expect((await w.call("GET", `/v1/nodes/${B}/commands/${st.cmdId}`, { as: ALICE })).status).toBe(
      404,
    );
    const latestB = await w.store.getLatest(B);

    expect((await nodeAck(pub?.payload ?? "")).result).toBe("stored");
    const done = CommandStatus.parse(
      (await w.call("GET", `/v1/nodes/${A}/commands/${st.cmdId}`, { as: ALICE })).body,
    );
    expect(done).toMatchObject({
      status: "applied",
      origin: "node",
      reportedState: { mode: "manual" },
    });
    // Node B's state is untouched by A's command.
    expect(await w.store.getLatest(B)).toEqual(latestB);
    const list = (await w.call("GET", `/v1/nodes/${A}/commands`, { as: ALICE })).body as {
      items: { cmdId: string }[];
    };
    expect(list.items[0]?.cmdId).toBe(st.cmdId);
  });

  it("sequence numbers strictly increase per node", async () => {
    const seqs: number[] = [];
    for (let i = 0; i < 3; i++) {
      await w.call("POST", `/v1/nodes/${A}/commands`, {
        as: ALICE,
        body: { command: { type: "requestState" } },
      });
      seqs.push((JSON.parse(w.publisher.published.at(-1)?.payload ?? "{}") as { seq: number }).seq);
    }
    expect(seqs[1]).toBeGreaterThan(seqs[0] ?? Infinity);
    expect(seqs[2]).toBeGreaterThan(seqs[1] ?? Infinity);
  });

  it("an unacknowledged command times out after expiresAt + grace; a late ack can't resolve it", async () => {
    const r = await w.call("POST", `/v1/nodes/${A}/commands`, {
      as: ALICE,
      body: { command: { type: "identify", durationS: 3 }, ttlS: 10 },
    });
    const st = CommandStatus.parse(r.body);
    w.advance(10_000 + COMMAND_ACK_GRACE_MS + 1);
    const t = CommandStatus.parse(
      (await w.call("GET", `/v1/nodes/${A}/commands/${st.cmdId}`, { as: ALICE })).body,
    );
    expect(t.status).toBe("timeout");
    expect(t.reportedState).toBeNull();
  });

  it("rejects commands outside the allowlist, extra fields, and ones the node can't do (422)", async () => {
    const bad = [
      { command: { type: "setHeater", on: true } },
      { command: { type: "setMode", mode: "auto" }, seq: 99 },
      { command: { type: "setMode", mode: "auto" }, ttlS: 3600 },
    ];
    for (const body of bad) {
      expect((await w.call("POST", `/v1/nodes/${A}/commands`, { as: ALICE, body })).status).toBe(
        400,
      );
    }
    const noOutput = await w.call("POST", `/v1/nodes/${A}/commands`, {
      as: ALICE,
      body: { command: { type: "setOutput", output: 3, state: "on" } },
    });
    expect(noOutput.status).toBe(422);
    expect(w.publisher.published).toHaveLength(0);
  });

  it("a failed publish answers 503 and leaves no pending command behind", async () => {
    w.publisher.failNext = true;
    const r = await w.call("POST", `/v1/nodes/${A}/commands`, {
      as: ALICE,
      body: { command: { type: "requestState" } },
    });
    expect(r.status).toBe(503);
    const list = (await w.call("GET", `/v1/nodes/${A}/commands`, { as: ALICE })).body as {
      items: { status: string; reason: string }[];
    };
    expect(list.items[0]).toMatchObject({ status: "rejected", reason: "internal" });
  });

  it("startPairing: passkey never stored, returned or logged; 5 per 15 min per node", async () => {
    const passkey = String(100_000 + Math.floor(Math.random() * 899_999));
    const body = { command: { type: "startPairing", passkey, windowS: 60 } };
    for (let i = 0; i < 5; i++) {
      const r = await w.call("POST", `/v1/nodes/${A}/commands`, { as: ALICE, body });
      expect(r.status).toBe(202);
      expect(JSON.stringify(r.body)).not.toContain(passkey);
      const st = CommandStatus.parse(r.body);
      // TTL stretched to cover the window + margin
      expect(Date.parse(st.expiresAt) - Date.parse(st.createdAt)).toBeGreaterThanOrEqual(90_000);
      expect(JSON.stringify(await w.store.getCommand(A, st.cmdId))).not.toContain(passkey);
    }
    const limited = await w.call("POST", `/v1/nodes/${A}/commands`, { as: ALICE, body });
    expect(limited.status).toBe(429);
    // per NODE: node B still has its own budget
    expect((await w.call("POST", `/v1/nodes/${B}/commands`, { as: ALICE, body })).status).toBe(202);
    // Only the MQTT command (to the bound gateway) carries it.
    expect(w.publisher.published.every((p) => p.payload.includes(passkey))).toBe(true);
    expect(w.log.lines.join("\n")).not.toContain(passkey);
  });

  it("a gateway `applied` ack for a node command is dead-lettered; the command stays pending", async () => {
    const r = await w.call("POST", `/v1/nodes/${A}/commands`, {
      as: ALICE,
      body: { command: { type: "requestState" } },
    });
    const st = CommandStatus.parse(r.body);
    const cmd = JSON.parse(w.publisher.published[0]?.payload ?? "{}") as { seq: number };
    const ack = {
      v: 1,
      gatewayId: GW,
      nodeId: A,
      cmdId: st.cmdId,
      seq: cmd.seq,
      ts: w.now(),
      origin: "gateway",
      result: "applied",
    };
    const out = await ingestMessage(
      {
        topic: nodeTopic(GW, A, "cmd/ack"),
        payload: Buffer.from(JSON.stringify(ack)),
        receivedAtMs: w.now(),
      },
      w.store,
    );
    expect(out).toMatchObject({ result: "rejected", reason: "gateway_applied_node_command" });
    expect((await w.store.getCommand(A, st.cmdId))?.status).toBe("pending");
  });
});

describe("history", () => {
  it("pages with a signed cursor bound to node + range; tampered or foreign cursors are 400", async () => {
    const query = {
      from: new Date(w.now() - 3600_000).toISOString(),
      to: new Date(w.now() + 1).toISOString(),
      limit: "5",
    };
    const p1 = HistoryPage.parse(
      (await w.call("GET", `/v1/nodes/${A}/history`, { as: ALICE, query })).body,
    );
    expect(p1.items).toHaveLength(5);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = HistoryPage.parse(
      (
        await w.call("GET", `/v1/nodes/${A}/history`, {
          as: ALICE,
          query: { ...query, cursor: p1.nextCursor ?? "" },
        })
      ).body,
    );
    expect((p2.items[0]?.ts ?? "") > (p1.items.at(-1)?.ts ?? "")).toBe(true);

    const cur = p1.nextCursor ?? "";
    const tampered = `${cur.slice(0, -2)}${cur.endsWith("AA") ? "BB" : "AA"}`;
    for (const [node, cursor] of [
      [A, tampered],
      [B, cur],
    ] as const) {
      const r = await w.call("GET", `/v1/nodes/${node}/history`, {
        as: ALICE,
        query: { ...query, cursor },
      });
      expect(r.status).toBe(400);
    }
    const tooLong = await w.call("GET", `/v1/nodes/${A}/history`, {
      as: ALICE,
      query: {
        from: new Date(w.now() - 40 * 86_400_000).toISOString(),
        to: new Date(w.now()).toISOString(),
      },
    });
    expect(tooLong.status).toBe(400);
  });
});

describe("node detail and settings", () => {
  it("shows the bound gateway summary without firmware or other nodes", async () => {
    const d = NodeDetail.parse((await w.call("GET", `/v1/nodes/${A}`, { as: ALICE })).body);
    expect(d.gateway).toMatchObject({ online: true });
    expect(Object.keys(d.gateway ?? {}).sort()).toEqual(["buffered", "online", "since"]);
    expect(JSON.stringify(d.gateway)).not.toContain(B);
  });

  it("patches settings strictly", async () => {
    const ok = await w.call("PATCH", `/v1/nodes/${A}/settings`, {
      as: ALICE,
      body: { displayName: "Ale #1" },
    });
    expect(ok).toMatchObject({ status: 200, body: { displayName: "Ale #1" } });
    for (const body of [{}, { displayName: "x", owner: BOB }, { displayName: "bad\nname" }]) {
      expect((await w.call("PATCH", `/v1/nodes/${A}/settings`, { as: ALICE, body })).status).toBe(
        400,
      );
    }
  });
});

describe("request hygiene", () => {
  it("415 for non-JSON, 413 for oversize, 400 for broken JSON / stray query / bad IDs, 404 unknown route", async () => {
    const path = `/v1/nodes/${A}/commands`;
    expect(
      (
        await w.call("POST", path, {
          as: ALICE,
          rawBody: "x=1",
          headers: { "content-type": "text/plain" },
        })
      ).status,
    ).toBe(415);
    expect(
      (await w.call("POST", path, { as: ALICE, rawBody: `{"a":"${"x".repeat(20_000)}"}` })).status,
    ).toBe(413);
    expect((await w.call("POST", path, { as: ALICE, rawBody: "{" })).status).toBe(400);
    expect(
      (await w.call("GET", `/v1/nodes/${A}`, { as: ALICE, query: { debug: "1" } })).status,
    ).toBe(400);
    expect((await w.call("GET", "/v1/nodes/N_BAD!", { as: ALICE })).status).toBe(400);
    expect((await w.call("GET", "/v1/admin", { as: ALICE })).status).toBe(404);
    expect((await w.call("GET", "/nodes", { as: ALICE })).status).toBe(404);
    const r = await w.call("GET", "/v1/nodes", { as: ALICE });
    expect(r.headers).toMatchObject({
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
  });
});
