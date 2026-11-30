// SPDX-License-Identifier: UNLICENSED
/**
 * Local-stack integration (needs `npm run local:up`): the REAL local API server (HTTPS,
 * same handlers as the Lambdas) + real cognito-local tokens + DynamoDB Local + Mosquitto
 * (mTLS/ACL) + an in-process rule-bridge + the simulator's gateway on MQTT.
 *
 * Proves end to end: 401 without a token, uniform 404 for another user's node (BOLA),
 * a command published as `svc.api` is acked by the simulated node and the command status
 * shows the DEVICE-REPORTED state, the pairing rate limit, gateway status + Last Will
 * storage in DynamoDB (ADR-0010), and that the ingest core dead-letters a gateway
 * `applied` ack for a node command on the real conditional write.
 *
 * Isolation: a fresh table per run, test users with runtime-generated passwords (kept in
 * memory only), identities `svc.itest` (bridge) and `svc.api` (publisher).
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  InitiateAuthCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { gatewayStatusTopic, keys, nodeTopic } from "@autobrew/shared";
import { FLEET_IDS, createScenario, startRealtime, type RealtimeHandle } from "@autobrew/simulator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DynamoApiStore } from "../../lambdas/adapters/aws/dynamo-api-store.ts";
import { DynamoIngestStore } from "../../lambdas/adapters/aws/dynamo-ingest-store.ts";
import { MqttCommandPublisher } from "../../lambdas/adapters/local/mqtt-publisher.ts";
import { generateClaimCode, hashClaimCode } from "../../lambdas/core/claim-code.ts";
import { MemoryDeadLetterSink } from "../../lambdas/core/dlq-entry.ts";
import { ingestMessage } from "../../lambdas/core/ingest.ts";
import type { ApiDeps } from "../../lambdas/core/ports.ts";
import { HmacCursorSigner, silentLogger } from "../../lambdas/core/support.ts";
import { uuidv7 } from "../../lambdas/core/uuid7.ts";
import {
  localTokenVerifier,
  readLocalEnvFile,
  readLocalTls,
} from "../../local/api-server/config.ts";
import { localHttpsConfig, localSecurityHeaders } from "../../local/lib/local-https.ts";
import { createApiServer } from "../../local/api-server/server.ts";
import { localDocClient } from "../../local/lib/dynamo.ts";
import { localEnv } from "../../local/lib/env.ts";
import { startRuleBridge, type RuleBridge } from "../../local/rule-bridge/bridge.ts";
import { generatePassword, localCognitoClient } from "../../local/seed/cognito.ts";
import { SimGateway } from "../../local/sim-gateway/sim-gateway.ts";
import { MqttGatewayTransport } from "../../local/sim-gateway/transport.ts";
import { dropTable, ensureTable } from "../../local/table/table.ts";

const GW = FLEET_IDS.gateway;
const A = FLEET_IDS.nodeA;
const C = FLEET_IDS.nodeC;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let db: DynamoDBDocumentClient;
let table: string;
let server: Server;
let base: string;
let bridge: RuleBridge;
let publisher: MqttCommandPublisher;
let gw: SimGateway;
let rt: RealtimeHandle;
const codes = new Map<string, string>();
const tokens = { alice: "", bob: "" };
const ca = readFileSync(join(localEnv.devcaDir, "https-ca", "ca.crt"));

/** HTTPS JSON request to the local API, trusting only the dev HTTPS CA. */
function api(
  method: string,
  path: string,
  o: { token?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = request(
      `${base}${path}`,
      {
        method,
        ca,
        minVersion: "TLSv1.2",
        headers: {
          ...(o.token === undefined ? {} : { authorization: `Bearer ${o.token}` }),
          ...(data === undefined ? {} : { "content-type": "application/json" }),
        },
      },
      (res) => {
        let s = "";
        res.on("data", (c: Buffer) => {
          s += c.toString("utf8");
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: s === "" ? {} : (JSON.parse(s) as Record<string, unknown>),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

/** Creates a cognito-local user with a runtime password and returns its access token. */
async function userToken(env: ReturnType<typeof readLocalEnvFile>, email: string): Promise<string> {
  const cog = localCognitoClient(env.cognito.endpoint);
  const pw = generatePassword();
  await cog.send(
    new AdminCreateUserCommand({
      UserPoolId: env.cognito.userPoolId,
      Username: email,
      MessageAction: "SUPPRESS",
      UserAttributes: [
        { Name: "email", Value: email },
        { Name: "email_verified", Value: "true" },
      ],
    }),
  );
  await cog.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: env.cognito.userPoolId,
      Username: email,
      Password: pw,
      Permanent: true,
    }),
  );
  const r = await cog.send(
    new InitiateAuthCommand({
      ClientId: env.cognito.clientId,
      AuthFlow: "USER_PASSWORD_AUTH",
      AuthParameters: { USERNAME: email, PASSWORD: pw },
    }),
  );
  const t = r.AuthenticationResult?.AccessToken;
  if (t === undefined) throw new Error("no access token from cognito-local");
  return t;
}

/**
 * Clears the retained `status` of `gatewayId` on the broker: a zero-length retained publish
 * as that gateway (the only identity the ACL lets write it), then a graceful disconnect
 * (no Last Will).
 */
async function clearRetainedGatewayStatus(gatewayId: string): Promise<void> {
  const link = await new MqttGatewayTransport({ protocolVersion: 5 }).open(gatewayId);
  const r = await link.publish(gatewayStatusTopic(gatewayId), new Uint8Array(0), {
    qos: 1,
    retain: true,
  });
  await link.close();
  if (!r.delivered) throw new Error(`could not clear retained status: ${r.reason}`);
}

/** Polls `fn` until it returns a truthy value (or times out). */
async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 30_000): Promise<T> {
  for (let waited = 0; waited < ms; waited += 250) {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  }
  throw new Error("timed out waiting");
}

beforeAll(async () => {
  const env = readLocalEnvFile();
  db = localDocClient(env.dynamoEndpoint);
  table = `AutoBrewApiItest${randomBytes(4).toString("hex")}`;
  await ensureTable(db, table);
  for (const nodeId of [A, FLEET_IDS.nodeB, C]) {
    const code = generateClaimCode();
    codes.set(nodeId, code);
    await db.send(
      new PutCommand({
        TableName: table,
        Item: {
          ...keys.nodeMeta(nodeId),
          nodeId,
          gatewayId: GW,
          claimCodeHash: await hashClaimCode(code),
          cmdSeq: 0,
          createdAt: new Date().toISOString(),
          gsi1pk: keys.gatewayIndexPk(GW),
          gsi1sk: `NODE#${nodeId}`,
        },
      }),
    );
  }
  // Flake fix (phase 2D-2): a previous run (or a killed `local:sim`) leaves the gateway's
  // Last Will RETAINED on the broker. The will carries no `ts`, so the bridge stamps it with
  // its RECEIVE time when the broker redelivers it at subscribe. The bridge handles one
  // message at a time and every retained status (all gateways) costs DynamoDB writes, which
  // are slow on a cold DynamoDB Local (first run), so that receive time can fall AFTER the
  // scenario's first `online` status (ts = scenario start = Date.now() below). The
  // timestamp guard then (correctly) treats `online` as older and drops it: STATUS stays
  // offline and no `online: true` EV# exists, exactly the two tests that failed. Clear the
  // retained status (empty retained publish, as the gateway) BEFORE the bridge subscribes,
  // so every run starts from the same broker state. Assertions are unchanged.
  await clearRetainedGatewayStatus(GW);

  const tag = randomBytes(4).toString("hex");
  tokens.alice = await userToken(env, `alice-${tag}@itest.localhost`);
  tokens.bob = await userToken(env, `bob-${tag}@itest.localhost`);

  bridge = await startRuleBridge({
    identity: "svc.itest",
    store: new DynamoIngestStore(db, table),
    dlq: new MemoryDeadLetterSink(),
    mqtt: { clean: true },
    log: () => undefined,
  });
  publisher = new MqttCommandPublisher("svc.api");
  const deps: ApiDeps = {
    store: new DynamoApiStore(db, table),
    publisher: () => Promise.resolve(publisher),
    verifier: localTokenVerifier(env),
    cursorSigner: () => Promise.resolve(new HmacCursorSigner(randomBytes(32))),
    log: silentLogger,
    now: () => Date.now(),
    newCmdId: () => uuidv7(),
    version: "itest",
  };
  server = createApiServer(deps, {
    tls: readLocalTls(),
    allowedOrigins: ["https://localhost:5173"],
    allowedHosts: localHttpsConfig().allowedHostnames,
    securityHeaders: localSecurityHeaders(),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `https://localhost:${String((server.address() as AddressInfo).port)}`;

  // Simulated gateway + nodes on the broker; acks the commands the API publishes.
  const { sim } = createScenario("gateway-outage-backfill", { seed: 3, startMs: Date.now() });
  gw = new SimGateway(new MqttGatewayTransport({ protocolVersion: 5 }), sim, {
    extraIdentities: [],
  });
  await gw.open();
  rt = startRealtime(sim, {
    speed: 1,
    onEvent: (e) => {
      void gw.handle(e);
    },
  });
  // Wait until node A's state (capabilities) has been ingested.
  await until(async () => {
    const r = await db.send(new GetCommand({ TableName: table, Key: keys.nodeLatest(A) }));
    return r.Item?.["caps"] !== undefined;
  });
}, 120_000);

afterAll(async () => {
  rt.stop();
  await gw.close();
  await publisher.close();
  await bridge.stop();
  await new Promise((r) => server.close(r));
  await dropTable(db, table);
});

describe("local API end to end", () => {
  it("401 without a token", async () => {
    expect((await api("GET", "/v1/nodes")).status).toBe(401);
  });

  it("claims, hides the node from another user (404) and shows the bound gateway", async () => {
    const claim = await api("POST", "/v1/nodes/claim", {
      token: tokens.alice,
      body: { nodeId: A, claimCode: codes.get(A) },
    });
    expect(claim.status).toBe(201);
    const bob = await api("GET", `/v1/nodes/${A}`, { token: tokens.bob });
    const none = await api("GET", "/v1/nodes/n-51a00000000000ee", { token: tokens.bob });
    expect(bob.status).toBe(404);
    expect((bob.body["error"] as { message: string }).message).toBe(
      (none.body["error"] as { message: string }).message,
    );
    const bobCmd = await api("POST", `/v1/nodes/${A}/commands`, {
      token: tokens.bob,
      body: { command: { type: "requestState" } },
    });
    expect(bobCmd.status).toBe(404);
    const d = await until(async () => {
      const r = await api("GET", `/v1/nodes/${A}`, { token: tokens.alice });
      return (r.body["gateway"] as { online?: boolean } | null)?.online === true ? r : null;
    });
    expect(Object.keys(d.body["gateway"] as object).sort()).toEqual([
      "buffered",
      "online",
      "since",
    ]);
  });

  it("a command is acked by the simulated node and its status shows the device-reported state", async () => {
    const r = await api("POST", `/v1/nodes/${A}/commands`, {
      token: tokens.alice,
      body: { command: { type: "setMode", mode: "manual" } },
    });
    expect(r.status).toBe(202);
    const cmdId = r.body["cmdId"] as string;
    const done = await until(async () => {
      const s = await api("GET", `/v1/nodes/${A}/commands/${cmdId}`, { token: tokens.alice });
      return s.body["status"] === "pending" ? null : s;
    });
    expect(done.body).toMatchObject({
      status: "applied",
      origin: "node",
      reportedState: { mode: "manual" },
    });
    const detail = await api("GET", `/v1/nodes/${A}`, { token: tokens.alice });
    expect((detail.body["control"] as { mode: string }).mode).toBe("manual");
  });

  it("rate limits startPairing to 5 per 15 min per node and never stores the passkey", async () => {
    const claimC = await api("POST", "/v1/nodes/claim", {
      token: tokens.bob,
      body: { nodeId: C, claimCode: codes.get(C) },
    });
    expect(claimC.status).toBe(201);
    const passkey = String(100_000 + (randomBytes(3).readUIntBE(0, 3) % 900_000));
    const body = { command: { type: "startPairing", passkey, windowS: 30 } };
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push(
        (await api("POST", `/v1/nodes/${C}/commands`, { token: tokens.bob, body })).status,
      );
    }
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
    const stored = await db.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "pk = :p AND begins_with(sk, :c)",
        ExpressionAttributeValues: { ":p": `NODE#${C}`, ":c": "CMD#" },
      }),
    );
    expect(stored.Items?.length).toBe(5);
    expect(JSON.stringify(stored.Items)).not.toContain(passkey);
  });

  it("dead-letters a gateway `applied` ack for a node command on the real conditional write", async () => {
    const r = await api("POST", `/v1/nodes/${A}/commands`, {
      token: tokens.alice,
      body: { command: { type: "identify", durationS: 2 } },
    });
    const cmdId = r.body["cmdId"] as string;
    const item = (
      await db.send(new GetCommand({ TableName: table, Key: keys.nodeCommand(A, cmdId) }))
    ).Item as { seq: number };
    const ack = {
      v: 1,
      gatewayId: GW,
      nodeId: A,
      cmdId,
      seq: item.seq,
      ts: Date.now(),
      origin: "gateway",
      result: "applied",
    };
    const out = await ingestMessage(
      {
        topic: nodeTopic(GW, A, "cmd/ack"),
        payload: Buffer.from(JSON.stringify(ack)),
        receivedAtMs: Date.now(),
      },
      new DynamoIngestStore(db, table),
    );
    // The type guard is checked first, so this holds even if the node's ack won the race.
    expect(out).toMatchObject({ result: "rejected", reason: "gateway_applied_node_command" });
    const after = (
      await db.send(new GetCommand({ TableName: table, Key: keys.nodeCommand(A, cmdId) }))
    ).Item as { origin?: string };
    expect(after.origin).not.toBe("gateway");
  });

  it("stores gateway status and the Last Will as STATUS + EV# items (ADR-0010)", async () => {
    rt.stop();
    await gw.close();
    // Reconnect as the gateway, then drop abruptly: the broker publishes the Last Will.
    const link = await new MqttGatewayTransport({ protocolVersion: 5 }).open(GW);
    await sleep(500);
    await link.drop("abrupt");
    const st = await until(async () => {
      const g = (await db.send(new GetCommand({ TableName: table, Key: keys.gatewayStatus(GW) })))
        .Item;
      return g?.["online"] === false ? g : null;
    });
    expect(st).toMatchObject({ gatewayId: GW, online: false, onlineSource: "status" });
    const evs = await db.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "pk = :p AND begins_with(sk, :e)",
        ExpressionAttributeValues: { ":p": `GW#${GW}`, ":e": "EV#" },
      }),
    );
    const flags = (evs.Items ?? []).map((e) => e["online"] as boolean);
    expect(flags).toContain(true);
    expect(flags.at(-1)).toBe(false);
    const d = await api("GET", `/v1/nodes/${A}`, { token: tokens.alice });
    expect((d.body["gateway"] as { online: boolean }).online).toBe(false);
  });
});
