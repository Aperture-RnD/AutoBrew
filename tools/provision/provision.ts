// SPDX-License-Identifier: UNLICENSED
/**
 * AWS provisioning for real devices (phase 3). Run by a human with an `aws login` session:
 *
 *   node tools/provision/provision.ts gateway --gateway-id gw-<id>
 *   node tools/provision/provision.ts node --node-id n-<uid> --gateway-id gw-<id>
 *   node tools/provision/provision.ts check
 *
 * `gateway` creates the IoT Thing (name = gatewayId = cert CN = MQTT client ID), a new
 * key pair + certificate (active), attaches the stack's least-privilege gateway policy
 * and the Thing, and writes — ONLY under the git-ignored `secrets/aws/` — the files the
 * gateway's NVS image builder (`firmware/gateway-esp32s3/tools/provision_gateway.py`)
 * expects: `<gw>/certificate.pem.crt`, `<gw>/private.pem.key`, `AmazonRootCA1.pem`
 * (fingerprint-pinned) and `iot-endpoint.txt`. AWS returns the private key exactly once;
 * it is never printed or logged.
 *
 * `node` writes the node's `NODE#<id>/META` binding (gateway + claim-code verifier) to the
 * deployed table with the same item shape and scrypt verifier as the local seed, so ingest
 * accepts the node's readings and a user can claim it. The claim code goes only to
 * `secrets/aws/claim-codes.json`.
 *
 * Nothing here deletes or rotates silently: an existing key file or META item makes the
 * command stop (rotation/revocation steps are in docs/deploy.md).
 */
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  AttachPolicyCommand,
  AttachThingPrincipalCommand,
  CreateKeysAndCertificateCommand,
  CreateThingCommand,
  DescribeEndpointCommand,
  DescribeThingCommand,
  GetPolicyCommand,
  IoTClient,
} from "@aws-sdk/client-iot";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { GatewayId, NodeId, keys, type NodeMetaItem } from "@autobrew/shared";
import { generateClaimCode, hashClaimCode } from "../../cloud/lambdas/core/claim-code.ts";
import { TABLE_NAME } from "../../cloud/infra/lib/data-stack.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SECRETS = join(REPO_ROOT, "secrets", "aws");

/** Names fixed by the CDK stacks (cloud/infra/lib/iot-stack.ts, data-stack.ts). */
const THING_TYPE = "AutoBrewGateway";
const GATEWAY_POLICY = "AutoBrewGatewayPolicy";

/**
 * Amazon Root CA 1, the root of IoT Core's ATS endpoints. Pinned by SHA-256 fingerprint so
 * a tampered download (or a wrong file) can never become the gateway's trust anchor.
 */
const AMAZON_ROOT_CA1_URL = "https://www.amazontrust.com/repository/AmazonRootCA1.pem";
const AMAZON_ROOT_CA1_SHA256 =
  "8E:CD:E6:88:4F:3D:87:B1:12:5B:A3:1A:C3:FC:B1:3D:70:16:DE:7F:57:CC:90:4F:E1:CB:97:C6:AE:98:19:6E";

/** Writes a file only the owner can read (Windows: protected by the secrets/ ACL). */
function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600, flag: "wx" }); // never overwrite
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows */
  }
}

/** Repo-relative path for messages (never file contents). */
const rel = (p: string): string => p.slice(REPO_ROOT.length).replaceAll("\\", "/");

/** AWS clients for the given profile/region (supports `aws login` sessions via the default chain). */
function clients(profile: string, region: string) {
  return {
    iot: new IoTClient({ region, profile }),
    db: DynamoDBDocumentClient.from(new DynamoDBClient({ region, profile }), {
      marshallOptions: { removeUndefinedValues: true },
    }),
  };
}

type Clients = ReturnType<typeof clients>;

/** True when an AWS SDK error has the given name. */
const isAwsError = (err: unknown, name: string): boolean =>
  (err as { name?: string } | null)?.name === name;

/** Downloads Amazon Root CA 1 once and refuses it unless its fingerprint matches the pin. */
async function ensureRootCa(): Promise<string> {
  const path = join(SECRETS, "AmazonRootCA1.pem");
  if (!existsSync(path)) {
    const res = await fetch(AMAZON_ROOT_CA1_URL);
    if (!res.ok) throw new Error(`Amazon Root CA 1 download failed (${String(res.status)})`);
    const pem = await res.text();
    if (new X509Certificate(pem).fingerprint256 !== AMAZON_ROOT_CA1_SHA256)
      throw new Error("Amazon Root CA 1 fingerprint mismatch: refusing the download");
    writePrivate(path, pem);
  } else if (new X509Certificate(readFileSync(path)).fingerprint256 !== AMAZON_ROOT_CA1_SHA256) {
    throw new Error(`${rel(path)} is not Amazon Root CA 1 (fingerprint mismatch)`);
  }
  return path;
}

/** Writes `mqtts://<ATS endpoint>:8883` for the NVS builder (not a secret, but kept out of git). */
async function ensureEndpointFile(c: Clients): Promise<string> {
  const path = join(SECRETS, "iot-endpoint.txt");
  const out = await c.iot.send(new DescribeEndpointCommand({ endpointType: "iot:Data-ATS" }));
  const host = out.endpointAddress;
  if (host === undefined || !/^[a-z0-9]+-ats\.iot\.[a-z0-9-]+\.amazonaws\.com$/.test(host))
    throw new Error("unexpected IoT ATS endpoint shape");
  const line = `mqtts://${host}:8883\n`;
  if (existsSync(path)) {
    if (readFileSync(path, "utf8") !== line)
      throw new Error(`${rel(path)} names a different endpoint`);
  } else writePrivate(path, line);
  return path;
}

/** `gateway`: Thing + certificate + policy, credentials into secrets/aws/<gw>/. */
async function provisionGateway(c: Clients, gatewayId: string): Promise<void> {
  const dir = join(SECRETS, gatewayId);
  const certPath = join(dir, "certificate.pem.crt");
  const keyPath = join(dir, "private.pem.key");
  if (existsSync(keyPath) || existsSync(certPath))
    throw new Error(
      `${rel(dir)} already holds credentials; revoke them first (docs/deploy.md) instead of overwriting`,
    );
  // Fail early, before creating anything, if the stack's policy is missing.
  await c.iot.send(new GetPolicyCommand({ policyName: GATEWAY_POLICY }));

  try {
    await c.iot.send(new CreateThingCommand({ thingName: gatewayId, thingTypeName: THING_TYPE }));
    console.log(`thing ${gatewayId}: created`);
  } catch (err) {
    if (!isAwsError(err, "ResourceAlreadyExistsException")) throw err;
    const t = await c.iot.send(new DescribeThingCommand({ thingName: gatewayId }));
    if (t.thingTypeName !== THING_TYPE) throw new Error(`thing ${gatewayId} has another type`);
    console.log(`thing ${gatewayId}: exists`);
  }

  const created = await c.iot.send(new CreateKeysAndCertificateCommand({ setAsActive: true }));
  const { certificateArn, certificateId, certificatePem, keyPair } = created;
  if (!certificateArn || !certificatePem || !keyPair?.PrivateKey)
    throw new Error("IoT did not return a certificate and key");
  // Persist the key first: AWS will never return it again.
  writePrivate(keyPath, keyPair.PrivateKey);
  writePrivate(certPath, certificatePem);
  await c.iot.send(new AttachPolicyCommand({ policyName: GATEWAY_POLICY, target: certificateArn }));
  await c.iot.send(
    new AttachThingPrincipalCommand({ thingName: gatewayId, principal: certificateArn }),
  );
  console.log(`certificate ${String(certificateId)}: active, policy + thing attached`);

  const ca = await ensureRootCa();
  const endpoint = await ensureEndpointFile(c);
  console.log(`wrote ${rel(certPath)}, ${rel(keyPath)}, ${rel(ca)}, ${rel(endpoint)}`);
  console.log(
    "next: python firmware/gateway-esp32s3/tools/provision_gateway.py --gateway-id " +
      `${gatewayId} --cert ${rel(certPath)} --key ${rel(keyPath)} --ca ${rel(ca)} --endpoint-file ${rel(endpoint)}`,
  );
}

/** `node`: META binding + claim verifier in the deployed table; code into secrets/aws/. */
async function provisionNode(c: Clients, nodeId: string, gatewayId: string): Promise<void> {
  const codesPath = join(SECRETS, "claim-codes.json");
  const codes: Record<string, string> = existsSync(codesPath)
    ? (JSON.parse(readFileSync(codesPath, "utf8")) as Record<string, string>)
    : {};
  const existing = (
    await c.db.send(
      new GetCommand({ TableName: TABLE_NAME, Key: keys.nodeMeta(nodeId), ConsistentRead: true }),
    )
  ).Item as NodeMetaItem | undefined;
  if (existing !== undefined)
    throw new Error(
      `${nodeId} is already provisioned (bound to ${existing.gatewayId}); nothing changed`,
    );

  const code = generateClaimCode();
  const item: NodeMetaItem = {
    ...keys.nodeMeta(nodeId),
    sk: "META",
    nodeId,
    gatewayId,
    claimCodeHash: await hashClaimCode(code),
    cmdSeq: 0,
    createdAt: new Date().toISOString(),
    gsi1pk: keys.gatewayIndexPk(gatewayId),
    gsi1sk: `NODE#${nodeId}`,
  };
  await c.db.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
      ConditionExpression: "attribute_not_exists(pk)",
    }),
  );
  codes[nodeId] = code;
  mkdirSync(SECRETS, { recursive: true });
  writeFileSync(codesPath, `${JSON.stringify(codes, null, 2)}\n`, { mode: 0o600 });
  console.log(`node ${nodeId}: bound to ${gatewayId}; claim code saved to ${rel(codesPath)}`);
}

/** `check`: read-only — confirms the session, policy, thing type, table and endpoint exist. */
async function check(c: Clients): Promise<void> {
  await c.iot.send(new GetPolicyCommand({ policyName: GATEWAY_POLICY }));
  await c.iot.send(new DescribeEndpointCommand({ endpointType: "iot:Data-ATS" }));
  await c.db.send(
    new GetCommand({ TableName: TABLE_NAME, Key: keys.nodeMeta("n-provision-check") }),
  );
  console.log(`ok: policy ${GATEWAY_POLICY}, ATS endpoint, table ${TABLE_NAME} reachable`);
}

/** CLI entry. */
async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "gateway-id": { type: "string" },
      "node-id": { type: "string" },
      profile: { type: "string", default: "autobrew-dev" },
      region: { type: "string", default: "us-east-2" },
    },
  });
  const c = clients(values.profile, values.region);
  const cmd = positionals[0];
  if (cmd === "check") return check(c);
  const gw = GatewayId.safeParse(values["gateway-id"]);
  if (!gw.success)
    throw new Error("--gateway-id must be a valid gateway ID (e.g. gw-a1b2c3d4e5f6)");
  if (cmd === "gateway") return provisionGateway(c, gw.data);
  if (cmd === "node") {
    const node = NodeId.safeParse(values["node-id"]);
    if (!node.success) throw new Error("--node-id must be a valid node ID (from `autobrew label`)");
    return provisionNode(c, node.data, gw.data);
  }
  throw new Error(
    "usage: provision.ts check | gateway --gateway-id <gw> | node --node-id <n> --gateway-id <gw>",
  );
}

main().catch((err: unknown) => {
  // Message only: SDK errors can embed request details, never print a stack or payload.
  console.error(`provision: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
