// SPDX-License-Identifier: UNLICENSED
/**
 * CDK synth checks (no AWS account, no deploy): the app synthesizes with cdk-nag
 * AwsSolutions and zero unacknowledged findings, nag really is active (a canary stack
 * with a known violation fails), and the templates carry the security decisions the
 * team made (ADR-0009 MFA off + SRP only, ADR-0010 presence rule, denied-publish alarm,
 * table shape = cloud/local/table/table.ts, least-privilege roles, WAF, HTTPS-only).
 * Lambda bundling is skipped here (`aws:cdk:bundling-stacks: []`); `npm run synth -w
 * cloud` bundles for real.
 */
import { App, Stack, Validations } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { AwsSolutionsChecks } from "cdk-nag";
import { API_ERROR_STATUS, ROUTES } from "@autobrew/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { tableDefinition } from "../../local/table/table.ts";
import { TLS_POLICY } from "../lib/http-security.ts";
import { buildStacks } from "../lib/stacks.ts";
import { productionRuntimeConfig } from "../lib/web-stack.ts";

const noBundling = { "aws:cdk:bundling-stacks": [] };

/** Builds the real app with nag attached. */
function realApp() {
  const app = new App({ context: noBundling });
  const stacks = buildStacks(app);
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return { app, stacks };
}

let t: Record<string, Template>;

beforeAll(() => {
  const { app, stacks } = realApp();
  app.synth(); // throws if cdk-nag reports any unacknowledged finding
  t = Object.fromEntries(Object.entries(stacks).map(([k, s]) => [k, Template.fromStack(s)]));
}, 120_000);

describe("cdk-nag", () => {
  it("is active: a canary stack with a known violation fails synthesis", () => {
    const app = new App({ context: noBundling });
    const s = new Stack(app, "Canary");
    new Bucket(s, "NoSslNoLogs");
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
    expect(() => app.synth()).toThrow(/AwsSolutions-S10|AwsSolutions-S1|Validation failed/);
  });
});

describe("AuthStack (ADR-0009)", () => {
  it("MFA OFF, Essentials plan, SRP-only public client", () => {
    t["auth"]?.hasResourceProperties("AWS::Cognito::UserPool", {
      MfaConfiguration: "OFF",
      UserPoolTier: "ESSENTIALS",
      Policies: { PasswordPolicy: Match.objectLike({ MinimumLength: 16, RequireSymbols: true }) },
    });
    t["auth"]?.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      GenerateSecret: false,
      ExplicitAuthFlows: ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
      PreventUserExistenceErrors: "ENABLED",
    });
    const flows = JSON.stringify(t["auth"]?.toJSON());
    expect(flows).not.toContain("USER_PASSWORD_AUTH");
  });
});

describe("DataStack mirrors the local table", () => {
  it("pk/sk, GSI1 keys-only, TTL, CMK, PITR, deletion protection", () => {
    const local = tableDefinition("AutoBrew");
    t["data"]?.hasResourceProperties("AWS::DynamoDB::GlobalTable", {
      TableName: "AutoBrew",
      KeySchema: local.KeySchema,
      AttributeDefinitions: Match.arrayWith(local.AttributeDefinitions ?? []),
      GlobalSecondaryIndexes: [
        Match.objectLike({ IndexName: "GSI1", Projection: { ProjectionType: "KEYS_ONLY" } }),
      ],
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
      SSESpecification: Match.objectLike({ SSEEnabled: true, SSEType: "KMS" }),
      Replicas: [
        Match.objectLike({
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
          DeletionProtectionEnabled: true,
        }),
      ],
    });
    t["data"]?.hasResourceProperties("AWS::KMS::Key", { EnableKeyRotation: true });
  });
});

describe("IotStack (ADR-0010, broker rejections)", () => {
  it("presence rule on $aws/events/presence/+/+ is the online/offline source", () => {
    t["iot"]?.hasResourceProperties("AWS::IoT::TopicRule", {
      TopicRulePayload: Match.objectLike({
        Sql: Match.stringLikeRegexp("FROM '\\$aws/events/presence/\\+/\\+'"),
        ErrorAction: Match.objectLike({ Sqs: Match.anyValue() }),
      }),
    });
  });

  it("five uplink rules feed raw payloads to ingest, each with a DLQ error action", () => {
    const rules = t["iot"]?.findResources("AWS::IoT::TopicRule") ?? {};
    const sqls = Object.values(rules).map(
      (r) =>
        (r as { Properties: { TopicRulePayload: { Sql: string } } }).Properties.TopicRulePayload
          .Sql,
    );
    expect(sqls.filter((s) => s.includes("encode(*, 'base64')"))).toHaveLength(5);
  });

  it("gateway policy is pinned to the Thing name (no other-gateway wildcards)", () => {
    const pol = JSON.stringify(t["iot"]?.findResources("AWS::IoT::Policy"));
    expect(pol).toContain("autobrew/v1/gw/${iot:Connection.Thing.ThingName}/node/*/telemetry");
    expect(pol).not.toMatch(/autobrew\/v1\/gw\/\*|autobrew\/v1\/gw\/\+/);
  });

  it("logs denied publishes and alarms on them", () => {
    t["iot"]?.hasResourceProperties("AWS::IoT::Logging", { DefaultLogLevel: "WARN" });
    t["iot"]?.hasResourceProperties("AWS::Logs::MetricFilter", {
      FilterPattern: Match.stringLikeRegexp("Publish-In"),
      MetricTransformations: [Match.objectLike({ MetricName: "DeniedPublishes" })],
    });
    t["iot"]?.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "DeniedPublishes",
      Threshold: 1,
    });
  });
});

describe("ApiStack", () => {
  it("one Lambda per route, Cognito authorizer with the access-token scope on every authed route", () => {
    const fns = t["api"]?.findResources("AWS::Lambda::Function") ?? {};
    const ops = Object.values(fns)
      .map(
        (f) =>
          (f as { Properties: { Environment?: { Variables?: Record<string, string> } } })
            .Properties,
      )
      .map((p) => p.Environment?.Variables?.["AUTOBREW_OPERATION"])
      .filter((x) => x !== undefined);
    expect(ops.sort()).toEqual(ROUTES.map((r) => r.operationId).sort());
    const methods = Object.values(t["api"]?.findResources("AWS::ApiGateway::Method") ?? {}).map(
      (m) =>
        (m as { Properties: { AuthorizationType: string; AuthorizationScopes?: string[] } })
          .Properties,
    );
    expect(methods).toHaveLength(ROUTES.length);
    expect(methods.filter((m) => m.AuthorizationType === "NONE")).toHaveLength(1);
    for (const m of methods.filter((x) => x.AuthorizationType === "COGNITO_USER_POOLS")) {
      expect(m.AuthorizationScopes).toEqual(["aws.cognito.signin.user.admin"]);
    }
  });

  it("never logs request data; WAF on the stage", () => {
    t["api"]?.hasResourceProperties("AWS::ApiGateway::Stage", {
      MethodSettings: Match.arrayWith([Match.objectLike({ DataTraceEnabled: false })]),
    });
    t["api"]?.resourceCountIs("AWS::WAFv2::WebACLAssociation", 1);
  });

  it("only sendCommand may publish, and only to cmd topics; no role has a managed policy", () => {
    const policies = Object.values(t["api"]?.findResources("AWS::IAM::Policy") ?? {});
    const publishers = policies.filter((p) => JSON.stringify(p).includes("iot:Publish"));
    expect(publishers).toHaveLength(1);
    expect(JSON.stringify(publishers[0])).toContain("/node/*/cmd");
    const roles = t["api"]?.findResources("AWS::IAM::Role") ?? {};
    const withManaged = Object.entries(roles).filter(([, r]) =>
      JSON.stringify(r).includes("ManagedPolicyArns"),
    );
    // Only API Gateway's account-level CloudWatch role (acknowledged with a reason).
    expect(withManaged).toHaveLength(1);
    expect(JSON.stringify(policies)).not.toContain('"dynamodb:*"');
  });
});

/** Environment variables of the assistantChat function in an ApiStack template. */
function assistantEnv(tpl: Template | undefined): Record<string, string> {
  const fns = Object.values(tpl?.findResources("AWS::Lambda::Function") ?? {}).map(
    (f) =>
      (
        f as {
          Properties: { Timeout?: number; Environment?: { Variables?: Record<string, string> } };
        }
      ).Properties,
  );
  const fn = fns.find((p) => p.Environment?.Variables?.["AUTOBREW_OPERATION"] === "assistantChat");
  return fn?.Environment?.Variables ?? {};
}

describe("Assistant wiring (ADR-0005)", () => {
  it("without LLM context the assistant gets no LLM config (it answers 503)", () => {
    const env = assistantEnv(t["api"]);
    expect(env["AUTOBREW_OPERATION"]).toBe("assistantChat");
    expect(env["LLM_BASE_URL"]).toBeUndefined();
    expect(env["LLM_MODEL_ID"]).toBeUndefined();
  });

  it("only assistantChat may read the LLM key secret, and nothing else may publish or put", () => {
    const policies = Object.entries(t["api"]?.findResources("AWS::IAM::Policy") ?? {});
    const readers = policies.filter(([, p]) =>
      JSON.stringify(p).includes("secretsmanager:GetSecretValue"),
    );
    // getNodeHistory (cursor key) and assistantChat (LLM key), each on its own secret.
    expect(readers).toHaveLength(2);
    const asst = readers.find(([id]) => id.startsWith("OpassistantChat"));
    expect(asst).toBeDefined();
    const doc = JSON.stringify(asst?.[1]);
    expect(doc).toContain("LlmApiKey");
    expect(doc).not.toContain("CursorKey");
    expect(doc).not.toContain("iot:Publish");
    expect(doc).not.toContain("dynamodb:PutItem");
    expect(doc).not.toContain("dynamodb:DeleteItem");
  });

  it("with context, gets base URL, model ID and the secret ARN (never a key value), 28 s timeout", () => {
    const app = new App({
      context: {
        ...noBundling,
        llmBaseUrl: "https://llm.example.test/api/v4",
        llmModelId: "example-model-1",
      },
    });
    const stacks = buildStacks(app);
    const tpl = Template.fromStack(stacks.api);
    const env = assistantEnv(tpl);
    expect(env["LLM_BASE_URL"]).toBe("https://llm.example.test/api/v4");
    expect(env["LLM_MODEL_ID"]).toBe("example-model-1");
    expect(env["LLM_REASONING_EFFORT"]).toBeUndefined();
    expect(JSON.stringify(env["LLM_SECRET_ARN"])).toContain("LlmApiKey");
    expect(Object.keys(env).some((k) => /KEY$|TOKEN|PASSWORD/i.test(k))).toBe(false);
    tpl.hasResourceProperties("AWS::Lambda::Function", {
      Timeout: 28,
      Environment: { Variables: Match.objectLike({ AUTOBREW_OPERATION: "assistantChat" }) },
    });
  });

  it("passes an allowlisted reasoning effort to the assistant only", () => {
    const app = new App({
      context: {
        ...noBundling,
        llmBaseUrl: "https://llm.example.test/v1",
        llmModelId: "example-reasoning-1",
        llmReasoningEffort: "none",
      },
    });
    const env = assistantEnv(Template.fromStack(buildStacks(app).api));
    expect(env["LLM_REASONING_EFFORT"]).toBe("none");
  });

  it("rejects a bad reasoning effort, or one without a model, at synth", () => {
    const bad = (context: Record<string, string>) => () =>
      buildStacks(new App({ context: { ...noBundling, ...context } }));
    expect(
      bad({
        llmBaseUrl: "https://llm.example.test/v1",
        llmModelId: "m",
        llmReasoningEffort: "max",
      }),
    ).toThrow(/llmReasoningEffort/);
    expect(bad({ llmReasoningEffort: "none" })).toThrow(/llmReasoningEffort/);
  });

  it("rejects a non-HTTPS base URL or a half-set config at synth", () => {
    const bad = (context: Record<string, string>) => () =>
      buildStacks(new App({ context: { ...noBundling, ...context } }));
    expect(bad({ llmBaseUrl: "http://llm.example.test/v1", llmModelId: "m" })).toThrow(/https/);
    expect(bad({ llmBaseUrl: "https://llm.example.test/v1" })).toThrow(/both/);
    expect(bad({ llmBaseUrl: "https://u:p@llm.example.test/v1", llmModelId: "m" })).toThrow(
      /https/,
    );
  });
});

describe("API Gateway error responses", () => {
  it("use the shared {error:{code,message,requestId}} shape", () => {
    const responses = Object.values(
      t["api"]?.findResources("AWS::ApiGateway::GatewayResponse") ?? {},
    ) as { Properties: { ResponseType: string; ResponseTemplates: Record<string, string> } }[];
    const types = responses.map((r) => r.Properties.ResponseType).sort();
    expect(types).toEqual(
      [
        "ACCESS_DENIED",
        "DEFAULT_4XX",
        "DEFAULT_5XX",
        "MISSING_AUTHENTICATION_TOKEN",
        "QUOTA_EXCEEDED",
        "THROTTLED",
        "UNAUTHORIZED",
        "WAF_FILTERED",
      ].sort(),
    );
    for (const r of responses) {
      const body = JSON.parse(r.Properties.ResponseTemplates["application/json"] ?? "{}") as {
        error: { code: string; message: string; requestId: string };
      };
      expect(Object.keys(API_ERROR_STATUS)).toContain(body.error.code);
      expect(body.error.requestId).toBe("$context.requestId");
    }
  });
});

describe("WebStack", () => {
  it("HTTPS only with security headers, WAF, OAC and /v1/* to the API", () => {
    t["web"]?.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          StrictTransportSecurity: Match.objectLike({ IncludeSubdomains: true, Preload: true }),
          FrameOptions: { FrameOption: "DENY", Override: true },
          ContentTypeOptions: { Override: true },
          ContentSecurityPolicy: Match.objectLike({
            ContentSecurityPolicy: Match.anyValue(),
          }),
        }),
      }),
    });
    const dist = JSON.stringify(t["web"]?.findResources("AWS::CloudFront::Distribution"));
    expect(dist).toContain('"PathPattern":"/v1/*"');
    // The public demo has its own behavior (own headers + SPA rewrite to /demo/index.html).
    expect(dist).toContain('"PathPattern":"/demo/*"');
    const fns = JSON.stringify(t["web"]?.findResources("AWS::CloudFront::Function"));
    expect(fns).toContain("/demo/index.html");
    expect(fns).toContain("location:{value:'/demo/'}");
    expect(dist).not.toContain("allow-all");
    t["web"]?.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
    // ADR-0013: default region us-east-2 → no CloudFront-scope WAF. The resulting
    // AwsSolutions-CFR2 finding must be acknowledged, or the beforeAll synth would throw.
    t["web"]?.resourceCountIs("AWS::WAFv2::WebACL", 0);
    expect(dist).not.toContain("WebACLId");
  });

  it("attaches the CloudFront-scope WAF when deployed in us-east-1", () => {
    const app = new App({ context: { ...noBundling, region: "us-east-1" } });
    const { web } = buildStacks(app);
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
    app.synth();
    const tw = Template.fromStack(web);
    tw.hasResourceProperties("AWS::WAFv2::WebACL", { Scope: "CLOUDFRONT" });
    expect(JSON.stringify(tw.findResources("AWS::CloudFront::Distribution"))).toContain("WebACLId");
  }, 120_000);
});

describe("TLS and runtime config", () => {
  it("the execute-api endpoint requires TLS 1.2+ (shared policy)", () => {
    t["api"]?.hasResourceProperties("AWS::ApiGateway::RestApi", {
      SecurityPolicy: TLS_POLICY.apiGatewaySecurityPolicy,
      EndpointAccessMode: TLS_POLICY.apiGatewayEndpointAccessMode,
    });
    expect(TLS_POLICY.apiGatewaySecurityPolicy).toMatch(/^SecurityPolicy_TLS13_1_2_/);
  });

  it("the production config.json is same-origin HTTPS, AWS Cognito, SRP only, MFA UI off", () => {
    const cfg = productionRuntimeConfig("us-east-2", "d111.cloudfront.net", "us-east-2_abc", "c1");
    expect(cfg.apiBaseUrl).toBe("https://d111.cloudfront.net/v1");
    expect(cfg.auth).toEqual({
      provider: "cognito",
      region: "us-east-2",
      userPoolId: "us-east-2_abc",
      userPoolClientId: "c1",
      authFlow: "USER_SRP_AUTH",
    });
    expect(cfg.features.mfa).toBe(false);
    expect(JSON.stringify(cfg)).not.toMatch(/PASSWORD|endpoint|mocks/i);
  });
});

describe("Gateway IoT policy matches the gateway firmware", () => {
  /** The policy document as JSON text with CloudFormation intrinsics flattened to text. */
  const policyText = () =>
    JSON.stringify(t["iot"]?.findResources("AWS::IoT::Policy")).replaceAll('\\"', '"');

  it("allows retained publishes only on the gateway's own status topic (Last Will, ADR-0010)", () => {
    const doc = Object.values(t["iot"]?.findResources("AWS::IoT::Policy") ?? {})[0] as {
      Properties: { PolicyDocument: { Statement: { Action: string; Resource: unknown }[] } };
    };
    const retain = doc.Properties.PolicyDocument.Statement.filter(
      (s) => s.Action === "iot:RetainPublish",
    );
    expect(retain).toHaveLength(1);
    const res = JSON.stringify(retain[0]?.Resource);
    expect(res).toContain("autobrew/v1/gw/${iot:Connection.Thing.ThingName}/status");
    expect(res).not.toContain("node");
    expect(policyText()).not.toMatch(/"iot:\*"|topic\/\*"|topic\/#/);
  });
});
