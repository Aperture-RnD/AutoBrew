// SPDX-License-Identifier: UNLICENSED
/**
 * LLM API key from AWS Secrets Manager (ADR-0005): fetched at runtime with the assistant
 * Lambda's role (GetSecretValue on this one secret only) and cached in memory with a TTL
 * (key-cache.ts). Only the secret's ARN is configuration; the value is never in env vars,
 * code, logs or the client.
 */
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { cachedKeySource, type ApiKeySource } from "../llm/key-cache.ts";

/** Key source backed by one Secrets Manager secret. */
export function secretsManagerKeySource(secretArn: string, ttlMs?: number): ApiKeySource {
  const sm = new SecretsManagerClient({});
  return cachedKeySource(
    async () => (await sm.send(new GetSecretValueCommand({ SecretId: secretArn }))).SecretString,
    ttlMs === undefined ? {} : { ttlMs },
  );
}
