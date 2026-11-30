// SPDX-License-Identifier: UNLICENSED
/**
 * Idempotent local seed: table + GSI1 + TTL, node provisioning (META binding + claim-code
 * verifier), cognito-local pool/client/demo user, demo ownership, and sample history.
 *
 * Generated credentials (demo password, claim codes) are written ONLY to
 * `secrets/local-dev/seed.json` (git-ignored) and never printed, so they can't leak into
 * terminal recordings, CI logs or AI transcripts. Non-secret identifiers (pool id,
 * client id, endpoints) go to `.docker-data/local-env.json` for the API server and web app.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { GatewayId, NodeId, keys, type NodeMetaItem, type OwnershipItem } from "@autobrew/shared";
import { encodePayload, runScenario } from "@autobrew/simulator";
import { localDocClient } from "../lib/dynamo.ts";
import { localEnv, loadFleet, type Fleet } from "../lib/env.ts";
import { DynamoIngestStore } from "../../lambdas/adapters/aws/dynamo-ingest-store.ts";
import { ingestMessage } from "../../lambdas/core/ingest.ts";
import { ensureTable } from "../table/table.ts";
import { generateClaimCode, hashClaimCode } from "../../lambdas/core/claim-code.ts";
import {
  ensureAppClient,
  ensureDemoUser,
  ensureUserPool,
  generatePassword,
  localCognitoClient,
} from "./cognito.ts";

/** Scenario and window used for the seeded sample history. */
const SAMPLE_SCENARIO = "normal-ale-fermentation";
const SAMPLE_WINDOW_MS = 24 * 3_600_000;

/** Shape of secrets/local-dev/seed.json (git-ignored; read by humans and e2e tests). */
export interface SeedSecrets {
  demoUser: { email: string; password: string };
  claimCodes: Record<string, string>;
}

/** Shape of .docker-data/local-env.json (non-secret, consumed by 2D/2E tooling). */
export interface LocalEnvFile {
  region: "local";
  tableName: string;
  dynamoEndpoint: string;
  cognito: {
    endpoint: string;
    userPoolId: string;
    clientId: string;
    issuer: string;
    jwksUri: string;
  };
  mqtt: { host: string; port: number };
  demoUser: { email: string; sub: string };
}

/** Options for {@link seed}. */
export interface SeedOptions {
  db?: DynamoDBDocumentClient;
  fleet?: Fleet;
  tableName?: string;
  cognitoEndpoint?: string;
  secretsPath?: string;
  envPath?: string;
  /** Skip sample history (tests). */
  history?: boolean;
  /** Replace every claim code (when the secrets file was lost). */
  rotateClaimCodes?: boolean;
  now?: number;
  log?: (line: string) => void;
}

/** Builds the demo-login record kept in the secrets file. */
function demoLogin(email: string, password: string): SeedSecrets["demoUser"] {
  return { email, password };
}

/** Writes a file readable only by the owner where the OS supports it. */
function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows: protected by the secrets/ directory ACL instead */
  }
}

/** True for DynamoDB's "condition not met" error. */
const isConditionFailure = (err: unknown): boolean =>
  (err as { name?: string } | null)?.name === "ConditionalCheckFailedException";

/** Provisions one node: META with binding + claim verifier (create-only, binding repair). */
async function provisionNode(
  db: DynamoDBDocumentClient,
  table: string,
  nodeId: string,
  gatewayId: string,
  secrets: SeedSecrets,
  rotate: boolean,
  log: (l: string) => void,
): Promise<void> {
  const existing = (
    await db.send(
      new GetCommand({ TableName: table, Key: keys.nodeMeta(nodeId), ConsistentRead: true }),
    )
  ).Item as NodeMetaItem | undefined;
  if (existing === undefined || rotate || secrets.claimCodes[nodeId] === undefined) {
    const code = generateClaimCode();
    const claimCodeHash = await hashClaimCode(code);
    if (existing === undefined) {
      const item: NodeMetaItem = {
        ...keys.nodeMeta(nodeId),
        sk: "META",
        nodeId,
        gatewayId,
        claimCodeHash,
        cmdSeq: 0,
        createdAt: new Date().toISOString(),
        gsi1pk: keys.gatewayIndexPk(gatewayId),
        gsi1sk: `NODE#${nodeId}`,
      };
      await db.send(
        new PutCommand({
          TableName: table,
          Item: item,
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      log(`provisioned ${nodeId} -> ${gatewayId}`);
    } else {
      await db.send(
        new UpdateCommand({
          TableName: table,
          Key: keys.nodeMeta(nodeId),
          UpdateExpression: "SET claimCodeHash = :h",
          ExpressionAttributeValues: { ":h": claimCodeHash },
        }),
      );
      log(`new claim code for ${nodeId}`);
    }
    secrets.claimCodes[nodeId] = code;
  }
  if (existing !== undefined && existing.gatewayId !== gatewayId) {
    // Fleet file moved the node: repair the binding (+ index) so ingest accepts the new gateway.
    await db.send(
      new UpdateCommand({
        TableName: table,
        Key: keys.nodeMeta(nodeId),
        UpdateExpression: "SET gatewayId = :g, gsi1pk = :p",
        ExpressionAttributeValues: { ":g": gatewayId, ":p": keys.gatewayIndexPk(gatewayId) },
      }),
    );
    log(`rebound ${nodeId}: ${existing.gatewayId} -> ${gatewayId}`);
  }
}

/** Gives `sub` ownership of `nodeId` (ownership edge + META.ownerSub), unless owned by someone else. */
async function claimForDemo(
  db: DynamoDBDocumentClient,
  table: string,
  sub: string,
  nodeId: string,
  displayName: string,
  log: (l: string) => void,
): Promise<void> {
  const now = new Date().toISOString();
  try {
    await db.send(
      new UpdateCommand({
        TableName: table,
        Key: keys.nodeMeta(nodeId),
        UpdateExpression: "SET ownerSub = :s, claimedAt = if_not_exists(claimedAt, :t)",
        ConditionExpression:
          "attribute_exists(pk) AND (attribute_not_exists(ownerSub) OR ownerSub = :s)",
        ExpressionAttributeValues: { ":s": sub, ":t": now },
      }),
    );
  } catch (err) {
    if (isConditionFailure(err)) {
      log(`WARN ${nodeId} is owned by another user (stale cognito data?); run npm run local:reset`);
      return;
    }
    throw err;
  }
  const edge: OwnershipItem = {
    ...keys.ownership(sub, nodeId),
    nodeId,
    claimedAt: now,
    settings: { displayName, channelLabels: [], outputLabels: [] },
  };
  try {
    await db.send(
      new PutCommand({
        TableName: table,
        Item: edge,
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
  } catch (err) {
    if (!isConditionFailure(err)) throw err; // already claimed: keep the owner's settings
  }
}

/** Runs the full seed. Returns the non-secret local env description. */
export async function seed(o: SeedOptions = {}): Promise<LocalEnvFile> {
  const log =
    o.log ??
    ((l: string) => {
      console.log(l);
    });
  const db = o.db ?? localDocClient();
  const table = o.tableName ?? localEnv.tableName;
  const fleet = o.fleet ?? loadFleet();
  const secretsPath = o.secretsPath ?? join(localEnv.localSecretsDir, "seed.json");
  const envPath = o.envPath ?? join(localEnv.dataDir, "local-env.json");
  const cognitoEndpoint = o.cognitoEndpoint ?? localEnv.cognitoEndpoint;

  // Validate fleet IDs with the shared schemas before they reach keys or topics.
  for (const g of fleet.gateways) {
    GatewayId.parse(g.gatewayId);
    for (const n of g.nodes) NodeId.parse(n.nodeId);
  }

  if (await ensureTable(db, table)) log(`created table ${table} (+GSI1, TTL)`);

  const secrets: SeedSecrets = existsSync(secretsPath)
    ? (JSON.parse(readFileSync(secretsPath, "utf8")) as SeedSecrets)
    : { demoUser: demoLogin(fleet.demoUser.email, ""), claimCodes: {} };

  for (const g of fleet.gateways) {
    for (const n of g.nodes) {
      await provisionNode(
        db,
        table,
        n.nodeId,
        g.gatewayId,
        secrets,
        o.rotateClaimCodes === true,
        log,
      );
    }
  }

  // Cognito: pool, public client, demo user (password generated once, kept in secrets/).
  const cog = localCognitoClient(cognitoEndpoint);
  const userPoolId = await ensureUserPool(cog);
  const clientId = await ensureAppClient(cog, userPoolId);
  const mustSetPw =
    secrets.demoUser.password === "" || secrets.demoUser.email !== fleet.demoUser.email;
  if (mustSetPw) secrets.demoUser = demoLogin(fleet.demoUser.email, generatePassword());
  const user = await ensureDemoUser(
    cog,
    userPoolId,
    fleet.demoUser.email,
    secrets.demoUser.password,
    mustSetPw,
  );
  if (user.created) log(`created demo user ${fleet.demoUser.email}`);

  const names = new Map(
    fleet.gateways.flatMap((g) => g.nodes.map((n) => [n.nodeId, n.displayName] as const)),
  );
  for (const nodeId of fleet.demoUser.claims) {
    await claimForDemo(db, table, user.sub, nodeId, names.get(nodeId) ?? nodeId, log);
  }

  // Sample history: the last 24 h of the simulator's `normal-ale-fermentation` scenario,
  // fed through the REAL ingest path (so it is stored exactly as live traffic would be).
  // Skipped once a fleet node already has a LATEST item (seed stays idempotent and fast).
  if (o.history !== false) {
    const now = o.now ?? Date.now();
    const probe = fleet.gateways[0]?.nodes[0]?.nodeId;
    const latest =
      probe === undefined
        ? undefined
        : await db.send(new GetCommand({ TableName: table, Key: keys.nodeLatest(probe) }));
    if (latest?.Item === undefined) {
      const store = new DynamoIngestStore(db, table);
      const run = runScenario(SAMPLE_SCENARIO, {
        seed: 1,
        startMs: now - SAMPLE_WINDOW_MS,
        durationMs: SAMPLE_WINDOW_MS,
      });
      let stored = 0;
      for (const e of run.events) {
        if (e.direction !== "uplink" || !e.valid) continue;
        const r = await ingestMessage(
          { topic: e.topic, payload: Buffer.from(encodePayload(e)), receivedAtMs: e.at },
          store,
        );
        // A valid simulator uplink being rejected means fleet file and simulator drifted.
        if (r.result === "rejected")
          throw new Error(
            `sample event #${String(e.index)} rejected (${r.reason}): ${r.detail.join("; ")}`,
          );
        stored++;
      }
      log(`sample history: ${String(stored)} messages from ${SAMPLE_SCENARIO} ingested`);
    }
  }

  writePrivate(secretsPath, `${JSON.stringify(secrets, null, 2)}\n`);
  const env: LocalEnvFile = {
    region: "local",
    tableName: table,
    dynamoEndpoint: localEnv.dynamoEndpoint,
    cognito: {
      endpoint: cognitoEndpoint,
      userPoolId,
      clientId,
      // Matches cloud/local/cognito/config.json (TokenConfig.IssuerDomain): the TLS proxy
      // origin, so issuer and JWKS are both HTTPS (ADR-0011).
      issuer: `${cognitoEndpoint}/${userPoolId}`,
      jwksUri: `${cognitoEndpoint}/${userPoolId}/.well-known/jwks.json`,
    },
    mqtt: { host: localEnv.mqttHost, port: localEnv.mqttPort },
    demoUser: { email: fleet.demoUser.email, sub: user.sub },
  };
  mkdirSync(dirname(envPath), { recursive: true });
  writeFileSync(envPath, `${JSON.stringify(env, null, 2)}\n`);
  log(`user pool ${userPoolId}, app client ${clientId}`);
  log(`non-secret endpoints/ids: ${envPath}`);
  log(`demo login + claim codes (git-ignored, not printed): ${secretsPath}`);
  return env;
}
