// SPDX-License-Identifier: UNLICENSED
/**
 * DynamoDB Local client factory. Refuses non-loopback endpoints so a mis-set env var can
 * never point the seed/reset tooling at a real AWS table.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { LOCAL_PLACEHOLDER_CREDENTIALS, localEnv } from "./env.ts";

/** Throws unless `endpoint` is an http(s) URL on a loopback host. */
export function assertLoopbackEndpoint(endpoint: string): void {
  const u = new URL(endpoint);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (!loopback || !["http:", "https:"].includes(u.protocol)) {
    throw new Error(`refusing non-loopback DynamoDB endpoint ${endpoint} (local tooling only)`);
  }
}

/** Document client for DynamoDB Local (removeUndefinedValues: optional fields stay absent). */
export function localDocClient(endpoint: string = localEnv.dynamoEndpoint): DynamoDBDocumentClient {
  assertLoopbackEndpoint(endpoint);
  const raw = new DynamoDBClient({
    endpoint,
    region: "local",
    credentials: LOCAL_PLACEHOLDER_CREDENTIALS,
    maxAttempts: 3,
  });
  return DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
}
