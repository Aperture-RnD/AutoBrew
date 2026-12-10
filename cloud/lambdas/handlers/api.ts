// SPDX-License-Identifier: UNLICENSED
/**
 * Lambda entry point for the REST API (API Gateway REST, Lambda proxy integration). CDK
 * deploys ONE function per OpenAPI operation from this file, each with
 * `AUTOBREW_OPERATION=<operationId>` and an IAM role scoped to what that route touches;
 * the router refuses every other operation in that function.
 *
 * Configuration (non-secret, set by CDK): TABLE_NAME, USER_POOL_ID, USER_POOL_CLIENT_ID,
 * AUTOBREW_OPERATION, AUTOBREW_VERSION, and for the history route CURSOR_SECRET_ARN (the
 * ARN only — the key itself is fetched from Secrets Manager at runtime, CLAUDE.md §1.1).
 * The assistant route also gets LLM_BASE_URL and LLM_MODEL_ID (non-secret, from CDK
 * context) and LLM_SECRET_ARN (the ARN of the provider API key; the key is fetched at
 * runtime and cached in memory). Without a base URL or model ID the assistant answers 503.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { DEFAULT_REQUIRED_SCOPE, assertDeployedAuthConfig } from "../core/auth-config.ts";
import type { ApiRequest, ApiResponse } from "../core/http.ts";
import type { ApiDeps, LlmProvider, Logger } from "../core/ports.ts";
import { handleApiRequest } from "../core/router.ts";
import { HmacCursorSigner, lazy } from "../core/support.ts";
import { uuidv7 } from "../core/uuid7.ts";
import { CognitoTokenVerifier } from "../adapters/aws/cognito-verifier.ts";
import { DynamoApiStore } from "../adapters/aws/dynamo-api-store.ts";
import { createIotPublisher } from "../adapters/aws/iot-publisher.ts";
import { secretsManagerKeySource } from "../adapters/aws/llm-key.ts";
import { powertoolsLogger } from "../adapters/aws/logger.ts";
import { isReasoningEffort, OpenAiCompatibleProvider } from "../adapters/llm/openai-compatible.ts";

/** Reads a required env var (fails the cold start loudly if CDK didn't set it). */
function required(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`missing env ${name}`);
  return v;
}

/**
 * The assistant's provider, or null when the deployment has no LLM configured (the route
 * then answers 503). Only the assistantChat function ever builds this.
 */
function createAssistantProvider(log: Logger): Promise<LlmProvider | null> {
  const baseUrl = process.env["LLM_BASE_URL"] ?? "";
  const model = process.env["LLM_MODEL_ID"] ?? "";
  if (baseUrl === "" || model === "") return Promise.resolve(null);
  // Optional; set (and allowlisted) only for reasoning models. Anything else fails the cold
  // start loudly instead of sending an unexpected value to the provider.
  const effort = process.env["LLM_REASONING_EFFORT"] ?? "";
  if (effort !== "" && !isReasoningEffort(effort)) {
    throw new Error("LLM_REASONING_EFFORT has an invalid value");
  }
  return Promise.resolve(
    new OpenAiCompatibleProvider({
      baseUrl,
      model,
      ...(effort === "" ? {} : { reasoningEffort: effort }),
      key: secretsManagerKeySource(required("LLM_SECRET_ARN")),
      log,
    }),
  );
}

/** Builds the dependencies once per container. */
function createDeps(): { deps: ApiDeps; operation: string } {
  const operation = required("AUTOBREW_OPERATION");
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  });
  // ADR-0008: deployed APIs accept only Cognito-issued tokens (never a generic issuer).
  const auth = assertDeployedAuthConfig({
    kind: "cognito",
    userPoolId: required("USER_POOL_ID"),
    clientId: required("USER_POOL_CLIENT_ID"),
    requiredScope: process.env["REQUIRED_SCOPE"] ?? DEFAULT_REQUIRED_SCOPE,
  });
  const log = powertoolsLogger(`api-${operation}`);
  const deps: ApiDeps = {
    store: new DynamoApiStore(db, required("TABLE_NAME")),
    publisher: lazy(createIotPublisher),
    verifier: new CognitoTokenVerifier(auth),
    cursorSigner: lazy(async () => {
      const sm = new SecretsManagerClient({});
      const s = await sm.send(
        new GetSecretValueCommand({ SecretId: required("CURSOR_SECRET_ARN") }),
      );
      if (s.SecretString === undefined) throw new Error("cursor secret has no string value");
      return new HmacCursorSigner(Buffer.from(s.SecretString, "utf8"));
    }),
    log,
    now: () => Date.now(),
    newCmdId: () => uuidv7(),
    version: process.env["AUTOBREW_VERSION"] ?? "0.0.0",
    ...(operation === "assistantChat"
      ? { assistant: lazy(() => createAssistantProvider(log)) }
      : {}),
  };
  return { deps, operation };
}

let cached: ReturnType<typeof createDeps> | undefined;

/** Lower-cases header names; drops multi-value duplicates (API Gateway keeps the last). */
function headersOf(h: APIGatewayProxyEvent["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (typeof v === "string") out[k.toLowerCase()] = v;
  return out;
}

/** API Gateway REST proxy event → ApiRequest. */
export function fromProxyEvent(e: APIGatewayProxyEvent): ApiRequest {
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(e.queryStringParameters ?? {}))
    if (typeof v === "string") query[k] = v;
  return {
    method: e.httpMethod,
    path: e.path,
    query,
    headers: headersOf(e.headers),
    body:
      e.body === null
        ? null
        : e.isBase64Encoded
          ? Buffer.from(e.body, "base64").toString("utf8")
          : e.body,
    requestId: e.requestContext.requestId,
  };
}

/** ApiResponse → API Gateway proxy result. */
export function toProxyResult(r: ApiResponse): APIGatewayProxyResult {
  return {
    statusCode: r.status,
    headers: r.headers,
    body: r.body === null ? "" : JSON.stringify(r.body),
  };
}

/** Lambda handler. */
export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  cached ??= createDeps();
  return toProxyResult(
    await handleApiRequest(fromProxyEvent(event), cached.deps, cached.operation),
  );
}
