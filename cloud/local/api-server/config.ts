// SPDX-License-Identifier: UNLICENSED
/**
 * Wiring of the local API server: the same core + DynamoDB adapter as the Lambdas, with
 * the local adapters (svc.api MQTT publisher, generic JWKS verifier for cognito-local).
 * Reads only NON-secret settings from `.docker-data/local-env.json` (written by
 * `npm run local:seed`) plus env overrides; TLS material is read from secrets/devca at
 * startup by this process only.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DynamoApiStore } from "../../lambdas/adapters/aws/dynamo-api-store.ts";
import {
  JwksTokenVerifier,
  LoopbackJwksFetcher,
} from "../../lambdas/adapters/local/jwks-verifier.ts";
import { MockLlmProvider } from "../../lambdas/adapters/llm/mock-llm.ts";
import { MqttCommandPublisher } from "../../lambdas/adapters/local/mqtt-publisher.ts";
import {
  DEFAULT_REQUIRED_SCOPE,
  validateAuthConfig,
  type AuthConfig,
} from "../../lambdas/core/auth-config.ts";
import type { ApiDeps } from "../../lambdas/core/ports.ts";
import { HmacCursorSigner, jsonLogger } from "../../lambdas/core/support.ts";
import { uuidv7 } from "../../lambdas/core/uuid7.ts";
import { localDocClient } from "../lib/dynamo.ts";
import { localEnv } from "../lib/env.ts";
import { readDevHttpsCa } from "../lib/local-https.ts";
import type { LocalEnvFile } from "../seed/seed.ts";

/** Reads `.docker-data/local-env.json` or explains how to create it. */
export function readLocalEnvFile(path = join(localEnv.dataDir, "local-env.json")): LocalEnvFile {
  if (!existsSync(path)) throw new Error(`${path} not found; run: npm run local:up`);
  return JSON.parse(readFileSync(path, "utf8")) as LocalEnvFile;
}

/** Auth config for cognito-local (explicit issuer + JWKS URI, ADR-0008). */
export function localAuthConfig(env: LocalEnvFile): AuthConfig {
  return validateAuthConfig({
    kind: "jwks",
    issuer: env.cognito.issuer,
    jwksUri: env.cognito.jwksUri,
    clientId: env.cognito.clientId,
    requiredScope: process.env["AUTOBREW_REQUIRED_SCOPE"] ?? DEFAULT_REQUIRED_SCOPE,
  });
}

/**
 * Token verifier for cognito-local: JWKS fetched over HTTPS through the TLS proxy,
 * trusting only the dev HTTPS CA (never disabling verification).
 */
export function localTokenVerifier(env: LocalEnvFile): JwksTokenVerifier {
  return new JwksTokenVerifier(localAuthConfig(env), new LoopbackJwksFetcher(readDevHttpsCa()));
}

/** Builds the dependencies for the local server. Returns a close() for the MQTT link. */
export function createLocalDeps(env: LocalEnvFile = readLocalEnvFile()): {
  deps: ApiDeps;
  close: () => Promise<void>;
} {
  const publisher = new MqttCommandPublisher("svc.api");
  // Local cursor key: random per process (cursors simply expire on restart).
  const signer = new HmacCursorSigner(randomBytes(32));
  // The local stack never needs an LLM key: the assistant answers with the deterministic
  // mock model from the same retrieved data and prompt (docs/assistant.md).
  const llm = new MockLlmProvider({ delayMs: 300 });
  const deps: ApiDeps = {
    store: new DynamoApiStore(localDocClient(env.dynamoEndpoint), env.tableName),
    publisher: () => Promise.resolve(publisher),
    verifier: localTokenVerifier(env),
    cursorSigner: () => Promise.resolve(signer),
    log: jsonLogger("local-api"),
    now: () => Date.now(),
    newCmdId: () => uuidv7(),
    version: "local",
    assistant: () => Promise.resolve(llm),
  };
  return { deps, close: () => publisher.close() };
}

/** TLS certificate + key for localhost (issued by the name-constrained dev HTTPS CA). */
export function readLocalTls(devcaDir = localEnv.devcaDir): { cert: Buffer; key: Buffer } {
  const cert = process.env["AUTOBREW_API_TLS_CERT"] ?? join(devcaDir, "localhost.crt");
  const key = process.env["AUTOBREW_API_TLS_KEY"] ?? join(devcaDir, "localhost.key");
  if (!existsSync(cert) || !existsSync(key)) {
    throw new Error(
      "dev TLS certificate missing; run: npm run devca (HTTPS only, no plain listener)",
    );
  }
  return { cert: readFileSync(cert), key: readFileSync(key) };
}
