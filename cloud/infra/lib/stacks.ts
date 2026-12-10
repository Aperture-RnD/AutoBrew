// SPDX-License-Identifier: UNLICENSED
/** Composes the AutoBrew stacks (used by bin/app.ts and the CDK unit test). */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "aws-cdk-lib";
import { ApiStack } from "./api-stack.ts";
import { AssistantStack } from "./assistant-stack.ts";
import { AuthStack } from "./auth-stack.ts";
import { DataStack } from "./data-stack.ts";
import { IotStack } from "./iot-stack.ts";
import { WebStack } from "./web-stack.ts";

/** The production web build (`npm run build:web`), relative to this file. */
const WEB_DIST = fileURLToPath(new URL("../../../web/dist", import.meta.url));
/** The public demo build (npm run -w web build:demo), published under /demo/. */
const WEB_DEMO_DIST = fileURLToPath(new URL("../../../web/dist-demo", import.meta.url));

/** Reads an optional string context value. */
function ctx(app: App, key: string): string | undefined {
  const v: unknown = app.node.tryGetContext(key);
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Creates all stacks in `app` and returns them. */
export function buildStacks(app: App) {
  // Region only (no account): env-agnostic for synth. The course-release account is locked
  // to us-east-2 (ADR-0013); a CloudFront-scope WAF can only be created in us-east-1, so the
  // edge WAF exists only when deploying there.
  const region = ctx(app, "region") ?? "us-east-2";
  const env = { region };
  const data = new DataStack(app, "AutoBrewData", {
    env,
    description: "AutoBrew data (DynamoDB, KMS, DLQ)",
  });
  const auth = new AuthStack(app, "AutoBrewAuth", {
    env,
    description: "AutoBrew Cognito user pool",
  });
  const iot = new IotStack(app, "AutoBrewIot", {
    env,
    description: "AutoBrew IoT Core policy, rules, ingest",
    table: data.table,
    key: data.key,
    dlq: data.dlq,
  });
  // Created before the API so the assistant route can get the LLM key secret's ARN.
  const assistant = new AssistantStack(app, "AutoBrewAssistant", {
    env,
    description: "AutoBrew assistant (LLM provider key secret)",
    key: data.key,
  });
  const api = new ApiStack(app, "AutoBrewApi", {
    env,
    description: "AutoBrew REST API",
    table: data.table,
    key: data.key,
    userPool: auth.userPool,
    client: auth.client,
    cursorSecret: data.cursorSecret,
    llmSecret: assistant.llmKey,
  });
  const domainName = ctx(app, "webDomainName");
  const certificateArn = ctx(app, "webCertificateArn");
  const web = new WebStack(app, "AutoBrewWeb", {
    env,
    description: "AutoBrew web (S3 + CloudFront)",
    api: api.api,
    edgeWaf: region === "us-east-1",
    // Publish the SPA only when a production build exists (npm run build:web), so plain
    // synth and the unit tests work without one.
    ...(existsSync(path.join(WEB_DIST, "index.html"))
      ? {
          site: {
            assetsDir: WEB_DIST,
            userPool: auth.userPool,
            client: auth.client,
            ...(existsSync(path.join(WEB_DEMO_DIST, "index.html"))
              ? { demoAssetsDir: WEB_DEMO_DIST }
              : {}),
          },
        }
      : {}),
    ...(domainName === undefined ? {} : { domainName }),
    ...(certificateArn === undefined ? {} : { certificateArn }),
  });
  return { data, auth, iot, api, web, assistant };
}
