// SPDX-License-Identifier: UNLICENSED
/**
 * Local-stack settings shared by the rule-bridge, seed script, sim-gateway and tests.
 * Everything here is non-secret (loopback endpoints, file locations). Credentials and
 * keys are only ever *paths* into git-ignored `secrets/`, read at runtime.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Repo root (cloud/local/lib → ../../..). */
export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

/** Reads an env var, falling back to `def`. Empty strings count as unset. */
function env(name: string, def: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? def : v;
}

/** Resolved local-stack configuration. */
export const localEnv = {
  /** DynamoDB table name (AWS: same name, created by the CDK data stack). */
  tableName: env("AUTOBREW_TABLE", "AutoBrew"),
  /** DynamoDB Local endpoint (loopback-bound in docker-compose.yml). */
  dynamoEndpoint: env("AUTOBREW_DYNAMODB_ENDPOINT", "http://127.0.0.1:8000"),
  /**
   * cognito-local, reached ONLY through the TLS proxy (ADR-0011); the emulator itself is
   * not published on any host port. Must match cognito/config.json `IssuerDomain`.
   */
  cognitoEndpoint: env("AUTOBREW_COGNITO_ENDPOINT", "https://localhost:9229"),
  /** Broker host/port. TLS server name is checked against the broker cert's SANs. */
  mqttHost: env("AUTOBREW_MQTT_HOST", "127.0.0.1"),
  mqttPort: Number(env("AUTOBREW_MQTT_PORT", "8883")),
  /** Dev PKI root (tools/devca output). */
  devcaDir: env("AUTOBREW_DEVCA_DIR", join(REPO_ROOT, "secrets", "devca")),
  /** Generated local credentials (demo user password, claim codes). Git-ignored. */
  localSecretsDir: env("AUTOBREW_LOCAL_SECRETS_DIR", join(REPO_ROOT, "secrets", "local-dev")),
  /** Non-secret runtime data (DLQ log, generated endpoint ids). Git-ignored (.docker-data/). */
  dataDir: env("AUTOBREW_LOCAL_DATA_DIR", join(REPO_ROOT, ".docker-data")),
  /** Fleet file: gateway/node IDs for devca, seed and the sim-gateway. */
  fleetPath: env("AUTOBREW_FLEET", join(REPO_ROOT, "cloud", "local", "dev-fleet.json")),
} as const;

/** One gateway in the fleet file. */
export interface FleetGateway {
  gatewayId: string;
  label?: string;
  nodes: { nodeId: string; displayName: string }[];
}

/** Parsed fleet file (IDs are validated by the consumers with the shared schemas). */
export interface Fleet {
  gateways: FleetGateway[];
  demoUser: { email: string; claims: string[] };
}

/** Loads the fleet file. Shape errors surface as exceptions at startup, not mid-run. */
export function loadFleet(path: string = localEnv.fleetPath): Fleet {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Fleet>;
  if (!Array.isArray(raw.gateways) || raw.demoUser === undefined)
    throw new Error(`malformed fleet file ${path}`);
  return { gateways: raw.gateways, demoUser: raw.demoUser };
}

/**
 * DynamoDB Local ignores credentials but the SDK insists on having some. These are
 * fixed, non-secret placeholders; real AWS credentials are never used against the
 * local endpoint (and the endpoint is never an AWS one).
 */
export const LOCAL_PLACEHOLDER_CREDENTIALS = {
  accessKeyId: "local",
  secretAccessKey: "local",
} as const;
