// SPDX-License-Identifier: UNLICENSED
/**
 * ApiStack: API Gateway REST API generated from the SHARED route table (the same table
 * that renders docs/api/openapi.yaml and drives the router), so infrastructure, docs and
 * code cannot drift. One Lambda per operation, each with a role holding only what that
 * route's handler touches.
 *
 * Gates in front of the handlers (defense in depth; the handler re-checks everything):
 *  - regional WAF (AWS managed common / known-bad-inputs / IP-reputation rules, per-IP
 *    rate limits, a stricter one on /v1/nodes/claim);
 *  - Cognito authorizer with the access-token scope on every authenticated route;
 *  - request validator (required parameters; body must be a JSON object);
 *  - stage throttling (and per-method throttling for claim and commands);
 *  - access logs + execution logs WITHOUT request/response data (no bodies, no tokens).
 * The SPA reaches the API same-origin through CloudFront (`/v1/*`), so no CORS is enabled.
 */
import { Aws, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import {
  AccessLogFormat,
  AuthorizationType,
  type CfnRestApi,
  CognitoUserPoolsAuthorizer,
  EndpointType,
  JsonSchemaType,
  LambdaIntegration,
  LogGroupLogDestination,
  MethodLoggingLevel,
  Model,
  RequestValidator,
  RestApi,
  type IResource,
  ResponseType,
} from "aws-cdk-lib/aws-apigateway";
import type { TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { Key } from "aws-cdk-lib/aws-kms";
import type { UserPool, UserPoolClient } from "aws-cdk-lib/aws-cognito";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import type { ISecret, Secret } from "aws-cdk-lib/aws-secretsmanager";
import { CfnWebACL, CfnWebACLAssociation } from "aws-cdk-lib/aws-wafv2";
import { ROUTES, API_VERSION } from "@autobrew/shared";
import { acknowledge } from "./nag.ts";
import { TLS_POLICY } from "./http-security.ts";
import type { Construct } from "constructs";
import { grantTable, type DdbAction } from "./iam.ts";
import { AutobrewFunction } from "./lambda.ts";
import { managedRule, rateRule } from "./waf.ts";

/** Props. */
export interface ApiStackProps extends StackProps {
  table: TableV2;
  key: Key;
  userPool: UserPool;
  client: UserPoolClient;
  cursorSecret: Secret;
  /**
   * Secret holding the LLM provider API key (AssistantStack). Only its ARN reaches the
   * assistant Lambda; the value is fetched at runtime.
   */
  llmSecret?: ISecret;
}

/**
 * API Gateway's own error responses, mapped onto the shared error codes
 * (shared/src/api/errors.ts). Messages are generic on purpose.
 */
const GATEWAY_ERRORS = [
  {
    type: ResponseType.UNAUTHORIZED,
    status: "401",
    code: "unauthorized",
    message: "Please sign in again.",
  },
  {
    type: ResponseType.ACCESS_DENIED,
    status: "403",
    code: "forbidden",
    message: "You don't have access to this.",
  },
  {
    type: ResponseType.WAF_FILTERED,
    status: "403",
    code: "forbidden",
    message: "This request was blocked.",
  },
  {
    type: ResponseType.MISSING_AUTHENTICATION_TOKEN,
    status: "404",
    code: "not_found",
    message: "Not found.",
  },
  {
    type: ResponseType.THROTTLED,
    status: "429",
    code: "rate_limited",
    message: "Too many requests. Try again in a moment.",
  },
  {
    type: ResponseType.QUOTA_EXCEEDED,
    status: "429",
    code: "rate_limited",
    message: "Too many requests. Try again later.",
  },
  // Catch-alls keep API Gateway's own status code (e.g. 413, 415, 502) and only fix the body.
  {
    type: ResponseType.DEFAULT_4XX,
    status: undefined,
    code: "validation_failed",
    message: "The request was not valid.",
  },
  {
    type: ResponseType.DEFAULT_5XX,
    status: undefined,
    code: "internal",
    message: "Something went wrong. Please try again.",
  },
] as const;

/**
 * Non-secret LLM configuration from CDK context (`-c llmBaseUrl=... -c llmModelId=...` or
 * cdk.json). Both empty = assistant not configured: the route answers 503.
 */
export interface LlmConfig {
  baseUrl: string;
  modelId: string;
  /** Optional `llmReasoningEffort`: set only for reasoning models (e.g. "none"). */
  reasoningEffort: string;
}

/** Allowed `llmReasoningEffort` values (mirrors REASONING_EFFORTS in the LLM adapter). */
const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high"];

/** Reads and sanity-checks the LLM context values (HTTPS base URL, plain model ID). */
export function llmConfigFromContext(scope: Construct): LlmConfig {
  const get = (k: string): string => {
    const v: unknown = scope.node.tryGetContext(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const baseUrl = get("llmBaseUrl");
  const modelId = get("llmModelId");
  if ((baseUrl === "") !== (modelId === "")) {
    throw new Error("set both llmBaseUrl and llmModelId context values, or neither");
  }
  if (baseUrl !== "" && !/^https:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(baseUrl)) {
    throw new Error("llmBaseUrl must be an https URL without credentials, query or fragment");
  }
  if (modelId !== "" && !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(modelId)) {
    throw new Error("llmModelId has an invalid format");
  }
  const reasoningEffort = get("llmReasoningEffort");
  if (reasoningEffort !== "" && baseUrl === "") {
    throw new Error("llmReasoningEffort needs llmBaseUrl and llmModelId");
  }
  if (reasoningEffort !== "" && !REASONING_EFFORTS.includes(reasoningEffort)) {
    throw new Error(`llmReasoningEffort must be one of: ${REASONING_EFFORTS.join(", ")}`);
  }
  return { baseUrl, modelId, reasoningEffort };
}

/** Scope every Cognito access token from SRP sign-in carries (handler checks it too). */
const ACCESS_SCOPE = "aws.cognito.signin.user.admin";
/** Stage name; the `/v1` base path is a resource so `event.path` = `/v1/...` as locally. */
export const STAGE = "prod";

/**
 * DynamoDB actions per operation — exactly the store methods each handler calls
 * (router ownership check = GetItem on every node-scoped route).
 */
const TABLE_ACTIONS: Record<string, DdbAction[]> = {
  getHealth: [],
  listNodes: ["dynamodb:Query", "dynamodb:BatchGetItem"],
  // getMeta/getOwnership, listOwnerships, rate limit + META update, edge put (transaction)
  claimNode: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem", "dynamodb:PutItem"],
  getNode: ["dynamodb:GetItem"],
  releaseNode: ["dynamodb:GetItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem"],
  getNodeHistory: ["dynamodb:GetItem", "dynamodb:Query"],
  getNodeSettings: ["dynamodb:GetItem"],
  updateNodeSettings: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
  // META binding, LATEST caps, rate limit + cmdSeq ADD, CMD# put, fail on publish error
  sendCommand: ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"],
  listCommands: ["dynamodb:GetItem", "dynamodb:Query"],
  getCommand: ["dynamodb:GetItem"],
  // Read-only retrieval (ownership GetItem, owned-node Query, LATEST BatchGetItem, META and
  // gateway STATUS GetItem, history Query) + UpdateItem for the rate-limit counters only.
  assistantChat: [
    "dynamodb:GetItem",
    "dynamodb:Query",
    "dynamodb:BatchGetItem",
    "dynamodb:UpdateItem",
  ],
};

/** Functions that need more than the default 10 s / 256 MB. */
const FUNCTION_SIZING: Record<string, { timeoutS: number; memoryMb: number }> = {
  // LLM call deadline is 22 s (core/assistant.ts); API Gateway stops waiting at 29 s.
  assistantChat: { timeoutS: 28, memoryMb: 512 },
};

/** Per-method throttles (requests/s, burst) beyond the stage default. */
const METHOD_THROTTLES: Record<string, { rate: number; burst: number }> = {
  claimNode: { rate: 1, burst: 5 },
  sendCommand: { rate: 5, burst: 10 },
  assistantChat: { rate: 2, burst: 5 },
};

/** The REST API. */
export class ApiStack extends Stack {
  readonly api: RestApi;

  /** Creates the API, one function per route, WAF and logging. */
  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const llm = llmConfigFromContext(this);
    const accessLogs = new LogGroup(this, "AccessLogs", {
      retention: RetentionDays.ONE_YEAR,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const methodOptions: Record<
      string,
      { throttlingRateLimit: number; throttlingBurstLimit: number }
    > = {};
    for (const r of ROUTES) {
      const t = METHOD_THROTTLES[r.operationId];
      if (t) {
        methodOptions[`/v1${r.path}/${r.method.toUpperCase()}`] = {
          throttlingRateLimit: t.rate,
          throttlingBurstLimit: t.burst,
        };
      }
    }

    this.api = new RestApi(this, "Api", {
      restApiName: "autobrew-api",
      description: `AutoBrew REST API ${API_VERSION} (generated from shared/src/api/routes.ts)`,
      endpointTypes: [EndpointType.REGIONAL],
      cloudWatchRole: true,
      cloudWatchRoleRemovalPolicy: RemovalPolicy.RETAIN,
      disableExecuteApiEndpoint: false,
      deployOptions: {
        stageName: STAGE,
        accessLogDestination: new LogGroupLogDestination(accessLogs),
        accessLogFormat: AccessLogFormat.jsonWithStandardFields(),
        loggingLevel: MethodLoggingLevel.ERROR,
        // Never log request/response data: bodies can hold a pairing passkey or a claim code.
        dataTraceEnabled: false,
        metricsEnabled: true,
        throttlingRateLimit: 50,
        throttlingBurstLimit: 100,
        methodOptions,
      },
    });
    // TLS 1.2+ on the execute-api endpoint (shared policy, ADR-0011). The L2 construct has no
    // prop for these yet, so they are set on the underlying CfnRestApi.
    const cfnApi = this.api.node.defaultChild as CfnRestApi;
    cfnApi.addPropertyOverride("SecurityPolicy", TLS_POLICY.apiGatewaySecurityPolicy);
    cfnApi.addPropertyOverride("EndpointAccessMode", TLS_POLICY.apiGatewayEndpointAccessMode);

    // Errors API Gateway produces itself (bad or missing token, WAF block, throttling, a
    // failed integration) use the same {error:{code,message,requestId}} shape as the Lambdas,
    // so the web app shows one kind of message and nothing reveals API Gateway internals.
    for (const g of GATEWAY_ERRORS) {
      this.api.addGatewayResponse(`Gw${g.type.responseType}`, {
        type: g.type,
        ...(g.status === undefined ? {} : { statusCode: g.status }),
        templates: {
          "application/json": JSON.stringify({
            error: { code: g.code, message: g.message, requestId: "$context.requestId" },
          }),
        },
      });
    }

    acknowledge(this.api, [
      {
        id: "AwsSolutions-IAM4",
        reason:
          "API Gateway's account-level CloudWatch role uses the AWS-managed AmazonAPIGatewayPushToCloudWatchLogs " +
          "policy; it is the documented way to enable execution/access logging and is not attached to any Lambda.",
        findings: [
          "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs",
        ],
      },
    ]);

    const authorizer = new CognitoUserPoolsAuthorizer(this, "Authorizer", {
      cognitoUserPools: [props.userPool],
      identitySource: "method.request.header.Authorization",
    });
    const validator = new RequestValidator(this, "Validator", {
      restApi: this.api,
      validateRequestBody: true,
      validateRequestParameters: true,
    });
    // Edge check only (must be a JSON object); the handler applies the strict zod schema.
    const jsonObject = new Model(this, "JsonObject", {
      restApi: this.api,
      contentType: "application/json",
      schema: { type: JsonSchemaType.OBJECT },
    });

    // Resources from the route table.
    const v1 = this.api.root.addResource("v1");
    const resources = new Map<string, IResource>([["", v1]]);
    const resourceFor = (path: string): IResource => {
      let cur: IResource = v1;
      let acc = "";
      for (const seg of path.split("/").filter(Boolean)) {
        acc += `/${seg}`;
        const existing = resources.get(acc);
        cur = existing ?? cur.addResource(seg);
        resources.set(acc, cur);
      }
      return cur;
    };

    for (const r of ROUTES) {
      const sizing = FUNCTION_SIZING[r.operationId];
      const assistant = r.operationId === "assistantChat";
      const fn = new AutobrewFunction(this, `Op${r.operationId}`, {
        entry: "api.ts",
        handler: "handler",
        description: `AutoBrew API ${r.operationId}`,
        ...(sizing
          ? { timeout: Duration.seconds(sizing.timeoutS), memorySize: sizing.memoryMb }
          : {}),
        environment: {
          AUTOBREW_OPERATION: r.operationId,
          AUTOBREW_VERSION: API_VERSION,
          TABLE_NAME: props.table.tableName,
          USER_POOL_ID: props.userPool.userPoolId,
          USER_POOL_CLIENT_ID: props.client.userPoolClientId,
          ...(r.operationId === "getNodeHistory"
            ? { CURSOR_SECRET_ARN: props.cursorSecret.secretArn }
            : {}),
          // Non-secret LLM config + the key secret's ARN (never its value).
          ...(assistant && llm.baseUrl !== "" && props.llmSecret
            ? {
                LLM_BASE_URL: llm.baseUrl,
                LLM_MODEL_ID: llm.modelId,
                ...(llm.reasoningEffort === ""
                  ? {}
                  : { LLM_REASONING_EFFORT: llm.reasoningEffort }),
                LLM_SECRET_ARN: props.llmSecret.secretArn,
              }
            : {}),
          POWERTOOLS_SERVICE_NAME: `autobrew-api-${r.operationId}`,
        },
      });
      grantTable(fn.role, props.table, props.key, TABLE_ACTIONS[r.operationId] ?? []);
      if (r.operationId === "getNodeHistory") {
        fn.role.addToPolicy(
          new PolicyStatement({
            actions: ["secretsmanager:GetSecretValue"],
            resources: [props.cursorSecret.secretArn],
          }),
        );
        fn.role.addToPolicy(
          new PolicyStatement({ actions: ["kms:Decrypt"], resources: [props.key.keyArn] }),
        );
      }
      if (assistant && props.llmSecret) {
        // Read the LLM key secret (this one secret only) and decrypt it with the data CMK.
        // No other AWS permission: the assistant has no path to publish commands or write data
        // beyond its own rate-limit counters.
        fn.role.addToPolicy(
          new PolicyStatement({
            actions: ["secretsmanager:GetSecretValue"],
            resources: [props.llmSecret.secretArn],
          }),
        );
        fn.role.addToPolicy(
          new PolicyStatement({ actions: ["kms:Decrypt"], resources: [props.key.keyArn] }),
        );
      }
      if (r.operationId === "sendCommand") {
        // Publish ONLY to node command topics (handler picks the topic from META binding).
        fn.role.addToPolicy(
          new PolicyStatement({
            actions: ["iot:Publish"],
            resources: [
              `arn:${Aws.PARTITION}:iot:${Aws.REGION}:${Aws.ACCOUNT_ID}:topic/autobrew/v1/gw/*/node/*/cmd`,
            ],
          }),
        );
        fn.role.addToPolicy(
          new PolicyStatement({ actions: ["iot:DescribeEndpoint"], resources: ["*"] }),
        );
        acknowledge(fn.role, [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "iot:DescribeEndpoint supports no resource-level permissions (AWS requires '*'); it only returns the " +
              "account's data endpoint so no endpoint is ever stored in config.",
            findings: ["Resource::*"],
          },
          {
            id: "AwsSolutions-IAM5",
            reason:
              "Commands may target any node the caller owns; the handler checks ownership and publishes only to " +
              "autobrew/v1/gw/{META.gatewayId}/node/{nodeId}/cmd. The grant is limited to the cmd suffix (no uplink topics).",
            findings: [
              "Resource::arn:<AWS::Partition>:iot:<AWS::Region>:<AWS::AccountId>:topic/autobrew/v1/gw/*/node/*/cmd",
            ],
          },
        ]);
      }

      const method = resourceFor(r.path).addMethod(
        r.method.toUpperCase(),
        new LambdaIntegration(fn.fn),
        {
          operationName: r.operationId,
          requestValidator: validator,
          ...(r.body ? { requestModels: { "application/json": jsonObject } } : {}),
          requestParameters: Object.fromEntries(
            [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => [
              `method.request.path.${m[1] ?? ""}`,
              true,
            ]),
          ),
          ...(r.auth === "cognito"
            ? {
                authorizer,
                authorizationType: AuthorizationType.COGNITO,
                authorizationScopes: [ACCESS_SCOPE],
              }
            : { authorizationType: AuthorizationType.NONE }),
        },
      );
      if (r.auth === "none") {
        acknowledge(method, [
          {
            id: "AwsSolutions-APIG4",
            reason:
              "GET /v1/health is the unauthenticated liveness probe; it returns only {status, version}.",
          },
          {
            id: "AwsSolutions-COG4",
            reason:
              "GET /v1/health is the unauthenticated liveness probe; it returns only {status, version}.",
          },
        ]);
      }
    }

    // Regional WAF on the stage (the CloudFront distribution has its own web ACL).
    const acl = new CfnWebACL(this, "ApiWaf", {
      scope: "REGIONAL",
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: "autobrew-api-waf",
        sampledRequestsEnabled: true,
      },
      rules: [
        managedRule("AWSManagedRulesCommonRuleSet", 0),
        managedRule("AWSManagedRulesKnownBadInputsRuleSet", 1),
        managedRule("AWSManagedRulesAmazonIpReputationList", 2),
        rateRule("PerIpRate", 3, 1000, 300),
        // Claim attempts per source IP (route table: 20 / hour; WAF minimum window semantics).
        rateRule("ClaimPerIp", 4, 10, 600, "/v1/nodes/claim"),
      ],
    });
    new CfnWebACLAssociation(this, "ApiWafAssociation", {
      resourceArn: this.api.deploymentStage.stageArn,
      webAclArn: acl.attrArn,
    });
  }
}
