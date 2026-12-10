// SPDX-License-Identifier: UNLICENSED
/**
 * WebStack: the SPA on a private S3 bucket behind CloudFront (Origin Access Control), and
 * the API on the same origin under `/v1/*` (no CORS needed, one TLS endpoint, one WAF).
 * HTTPS only (HTTP is redirected → no plain endpoint), security response headers (HSTS,
 * strict CSP, frame deny, nosniff, referrer policy), access logs, and a CloudFront-scope WAF
 * when deployed in us-east-1 (omitted for the us-east-2 course-release account, ADR-0013).
 *
 * TLS policy: TLSv1.2_2021 needs a custom domain certificate (ACM, us-east-1). Pass
 * context `webDomainName` + `webCertificateArn` (phase 3); without them the default
 * *.cloudfront.net certificate is used, whose minimum protocol CloudFront fixes.
 *
 * Header values and the TLS policy come from the ONE shared definition in
 * http-security.ts (ADR-0011), which the local API server, the cognito-local TLS proxy and
 * the web dev/preview servers use too; cloud/test/unit/http-security.test.ts proves the
 * synthesized policy equals it.
 */
import { Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import type { RestApi } from "aws-cdk-lib/aws-apigateway";
import { Certificate } from "aws-cdk-lib/aws-certificatemanager";
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  Function as CfFunction,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  HttpVersion,
  OriginRequestPolicy,
  PriceClass,
  ResponseHeadersPolicy,
  SecurityPolicyProtocol,
  SSLMethod,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { RestApiOrigin, S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from "aws-cdk-lib/aws-s3";
import { CfnWebACL } from "aws-cdk-lib/aws-wafv2";
import type { IUserPool, IUserPoolClient } from "aws-cdk-lib/aws-cognito";
import { BucketDeployment, Source } from "aws-cdk-lib/aws-s3-deployment";
import { acknowledge } from "./nag.ts";
import type { Construct } from "constructs";
import { managedRule, rateRule } from "./waf.ts";
import {
  CSP_PROFILES,
  HSTS,
  REFERRER_POLICY,
  TLS_POLICY,
  contentSecurityPolicy,
  staticSecurityHeaders,
} from "./http-security.ts";

/** Props. */
export interface WebStackProps extends StackProps {
  api: RestApi;
  /**
   * Attach a CloudFront-scope WAF. AWS only allows that web ACL in us-east-1, so it is off
   * for the course-release account locked to us-east-2 (ADR-0013); the API keeps its
   * regional WAF either way.
   */
  edgeWaf: boolean;
  /** Optional custom domain (both or neither). */
  domainName?: string;
  certificateArn?: string;
  /** The built SPA to publish; omitted when `web/dist` has not been built (synth-only runs). */
  site?: SiteContent;
}

/** The SPA build and the public identifiers its runtime `config.json` needs. */
export interface SiteContent {
  /** Absolute path of the production web build (`npm run build:web` → `web/dist`). */
  assetsDir: string;
  /**
   * Absolute path of the public demo build (`npm run -w web build:demo` → `web/dist-demo`),
   * published under `/demo/`. Omitted when it has not been built.
   */
  demoAssetsDir?: string;
  userPool: IUserPool;
  client: IUserPoolClient;
}

/**
 * The production runtime config (`/config.json`), resolved at deploy time from stack
 * references, so no pool ID, client ID or domain is ever written into the repo. Same
 * origin API behind CloudFront, AWS Cognito with SRP only, MFA UI off (ADR-0009); the web
 * app's `parseRuntimeConfig` rejects anything weaker in a production build.
 */
export function productionRuntimeConfig(
  region: string,
  origin: string,
  userPoolId: string,
  userPoolClientId: string,
) {
  return {
    apiBaseUrl: `https://${origin}/v1`,
    auth: {
      provider: "cognito",
      region,
      userPoolId,
      userPoolClientId,
      authFlow: "USER_SRP_AUTH",
    },
    features: { mfa: false },
  } as const;
}

/** Production CSP (shared definition): same-origin API, Cognito IdP for SRP sign-in. */
export function productionContentSecurityPolicy(region: string): string {
  return contentSecurityPolicy(CSP_PROFILES.production(region));
}

/** Headers CloudFront sets through dedicated `securityHeadersBehavior` fields. */
const DEDICATED_HEADERS = new Set([
  "strict-transport-security",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
]);

/** Shared Referrer-Policy values CloudFront can send (extend if the shared value changes). */
const CLOUDFRONT_REFERRER: Readonly<Record<string, HeadersReferrerPolicy>> = {
  "no-referrer": HeadersReferrerPolicy.NO_REFERRER,
  "same-origin": HeadersReferrerPolicy.SAME_ORIGIN,
  "strict-origin": HeadersReferrerPolicy.STRICT_ORIGIN,
  "strict-origin-when-cross-origin": HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
};

/** Shared TLS policy names → CloudFront viewer security policies. */
const CLOUDFRONT_TLS: Readonly<Record<string, SecurityPolicyProtocol>> = {
  "TLSv1.2_2021": SecurityPolicyProtocol.TLS_V1_2_2021,
};

/** Maps the shared referrer policy onto CloudFront's enum (fails synth if unsupported). */
function cloudFrontReferrerPolicy(): HeadersReferrerPolicy {
  const v = CLOUDFRONT_REFERRER[REFERRER_POLICY];
  if (v === undefined) throw new Error(`CloudFront cannot send Referrer-Policy ${REFERRER_POLICY}`);
  return v;
}

/** Maps the shared TLS policy onto CloudFront's enum (fails synth if unsupported). */
export function cloudFrontTlsPolicy(): SecurityPolicyProtocol {
  const v = CLOUDFRONT_TLS[TLS_POLICY.cloudFrontSecurityPolicy];
  if (v === undefined)
    throw new Error(`unknown CloudFront policy ${TLS_POLICY.cloudFrontSecurityPolicy}`);
  return v;
}

/** CloudFront + S3 for the SPA, `/v1/*` to the API. */
export class WebStack extends Stack {
  readonly distribution: Distribution;

  /** Creates buckets, headers policy, WAF and the distribution. */
  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const logs = new Bucket(this, "AccessLogs", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // CloudFront standard logging writes with ACLs.
      objectOwnership: ObjectOwnership.OBJECT_WRITER,
      lifecycleRules: [{ expiration: Duration.days(365) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acknowledge(logs, [
      {
        id: "AwsSolutions-S1",
        reason: "This bucket is the access-log destination itself (logging it would loop).",
      },
    ]);

    const site = new Bucket(this, "Site", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      serverAccessLogsBucket: logs,
      serverAccessLogsPrefix: "s3/",
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Everything below comes from http-security.ts; the CSP region is concrete because
    // every stack is pinned to one region (bin/app.ts), and Cognito lives in that region.
    const headers = new ResponseHeadersPolicy(this, "SecurityHeaders", {
      comment: "AutoBrew security headers (shared definition, ADR-0011)",
      securityHeadersBehavior: {
        strictTransportSecurity: {
          accessControlMaxAge: Duration.seconds(HSTS.maxAgeSeconds),
          includeSubdomains: HSTS.includeSubDomains,
          preload: HSTS.preload,
          override: true,
        },
        contentSecurityPolicy: {
          contentSecurityPolicy: productionContentSecurityPolicy(this.region),
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudFrontReferrerPolicy(), override: true },
      },
      // The remaining shared headers (Permissions-Policy, COOP, ...) as custom headers.
      customHeadersBehavior: {
        customHeaders: Object.entries(staticSecurityHeaders())
          .filter(([name]) => !DEDICATED_HEADERS.has(name))
          .map(([header, value]) => ({ header, value, override: true })),
      },
    });

    const waf = props.edgeWaf
      ? new CfnWebACL(this, "WebWaf", {
          scope: "CLOUDFRONT", // only valid in us-east-1 (stacks.ts sets edgeWaf from the region)
          defaultAction: { allow: {} },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: "autobrew-web-waf",
            sampledRequestsEnabled: true,
          },
          rules: [
            managedRule("AWSManagedRulesCommonRuleSet", 0),
            managedRule("AWSManagedRulesKnownBadInputsRuleSet", 1),
            managedRule("AWSManagedRulesAmazonIpReputationList", 2),
            rateRule("PerIpRate", 3, 2000, 300),
          ],
        })
      : undefined;

    // Client-side routes (no file extension) are served index.html. A bare "/demo" is
    // redirected to "/demo/" so it reaches the demo app instead of the real app's 404 page.
    const spaRewrite = new CfFunction(this, "SpaRewrite", {
      runtime: FunctionRuntime.JS_2_0,
      code: FunctionCode.fromInline(
        "function handler(event){var r=event.request;" +
          "if(r.uri==='/demo'){return {statusCode:301,statusDescription:'Moved Permanently',headers:{location:{value:'/demo/'}}};}" +
          "if(r.uri.indexOf('.')===-1){r.uri='/index.html';}return r;}",
      ),
    });

    // The public demo (separate build under /demo/, simulated data only). Its client-side
    // routes get the demo's own index.html, never the real app's.
    const demoRewrite = new CfFunction(this, "DemoSpaRewrite", {
      runtime: FunctionRuntime.JS_2_0,
      code: FunctionCode.fromInline(
        "function handler(event){var r=event.request;if(r.uri.indexOf('.')===-1){r.uri='/demo/index.html';}return r;}",
      ),
    });

    // Demo headers: production's, except the CSP profile (no Cognito origin; the Trusted
    // Types policy for the mock worker). See CSP_PROFILES.demo.
    const demoHeaders = new ResponseHeadersPolicy(this, "DemoSecurityHeaders", {
      comment: "AutoBrew demo security headers (shared definition, demo CSP profile)",
      securityHeadersBehavior: {
        strictTransportSecurity: {
          accessControlMaxAge: Duration.seconds(HSTS.maxAgeSeconds),
          includeSubdomains: HSTS.includeSubDomains,
          preload: HSTS.preload,
          override: true,
        },
        contentSecurityPolicy: {
          contentSecurityPolicy: contentSecurityPolicy(CSP_PROFILES.demo()),
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudFrontReferrerPolicy(), override: true },
      },
      customHeadersBehavior: {
        customHeaders: Object.entries(staticSecurityHeaders())
          .filter(([name]) => !DEDICATED_HEADERS.has(name))
          .map(([header, value]) => ({ header, value, override: true })),
      },
    });

    const custom =
      props.domainName !== undefined && props.certificateArn !== undefined
        ? {
            domainNames: [props.domainName],
            certificate: Certificate.fromCertificateArn(this, "Cert", props.certificateArn),
            minimumProtocolVersion: cloudFrontTlsPolicy(),
            sslSupportMethod: SSLMethod.SNI,
          }
        : {};

    // One origin (and one Origin Access Control) for the real app and the demo.
    const siteOrigin = S3BucketOrigin.withOriginAccessControl(site);

    this.distribution = new Distribution(this, "Cdn", {
      comment: "AutoBrew web + API",
      defaultRootObject: "index.html",
      httpVersion: HttpVersion.HTTP2_AND_3,
      priceClass: PriceClass.PRICE_CLASS_100,
      ...(waf === undefined ? {} : { webAclId: waf.attrArn }),
      enableLogging: true,
      logBucket: logs,
      logFilePrefix: "cloudfront/",
      ...custom,
      defaultBehavior: {
        origin: siteOrigin,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: headers,
        cachePolicy: CachePolicy.CACHING_OPTIMIZED,
        // SPA routing on the S3 behavior only, so API error statuses are never rewritten.
        functionAssociations: [
          { function: spaRewrite, eventType: FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors: {
        "/demo/*": {
          origin: siteOrigin,
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          responseHeadersPolicy: demoHeaders,
          cachePolicy: CachePolicy.CACHING_OPTIMIZED,
          functionAssociations: [
            { function: demoRewrite, eventType: FunctionEventType.VIEWER_REQUEST },
          ],
        },
        "/v1/*": {
          origin: new RestApiOrigin(props.api),
          viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: AllowedMethods.ALLOW_ALL,
          cachePolicy: CachePolicy.CACHING_DISABLED,
          originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: headers,
        },
      },
    });
    if (props.site !== undefined) this.publishSite(site, props.site);

    acknowledge(this.distribution, [
      {
        id: "AwsSolutions-CFR1",
        reason:
          "Homebrewers anywhere may subscribe; no geo restriction (WAF IP-reputation + rate rules apply).",
      },
      ...(waf === undefined
        ? [
            {
              id: "AwsSolutions-CFR2",
              reason:
                "ADR-0013: the course-release account is locked to us-east-2 and a CloudFront-scope WAF can only " +
                "be created in us-east-1. The API behind /v1/* keeps its regional WAF (managed rules + rate limits), " +
                "API Gateway throttling and the Cognito authorizer; the edge WAF returns post-submission.",
            },
          ]
        : []),
      ...(props.domainName === undefined
        ? [
            {
              id: "AwsSolutions-CFR4",
              reason:
                "No custom domain until phase 3: the default *.cloudfront.net certificate cannot set a minimum protocol. " +
                "Passing context webDomainName + webCertificateArn enables TLSv1.2_2021 (SNI).",
            },
          ]
        : []),
    ]);
  }

  /**
   * Uploads the SPA build plus a generated `config.json` to the private site bucket and
   * invalidates CloudFront so the new build is served at once. A `config.json` inside the
   * build is excluded so only the deploy-time one (stack references) can ever be served.
   */
  private publishSite(site: Bucket, content: SiteContent): void {
    const config = productionRuntimeConfig(
      this.region,
      this.distribution.distributionDomainName,
      content.userPool.userPoolId,
      content.client.userPoolClientId,
    );
    const deployment = new BucketDeployment(this, "SiteDeployment", {
      destinationBucket: site,
      sources: [
        Source.asset(content.assetsDir, { exclude: ["config.json", "mockServiceWorker.js"] }),
        Source.jsonData("config.json", config),
      ],
      prune: true, // remove files of earlier builds (hashed asset names change per build)
      // demo/ belongs to the demo deployment below; excluded here so this prune keeps it.
      exclude: ["demo/*"],
      distribution: this.distribution,
      distributionPaths: ["/*"],
      memoryLimit: 512,
    });
    if (content.demoAssetsDir !== undefined) {
      // The demo ships its own config.json (mock API under /demo/, mock sign-in) and the
      // mock worker; neither is served outside /demo/.
      const demo = new BucketDeployment(this, "DemoDeployment", {
        destinationBucket: site,
        destinationKeyPrefix: "demo/",
        sources: [Source.asset(content.demoAssetsDir)],
        prune: true,
        distribution: this.distribution,
        distributionPaths: ["/demo/*"],
        memoryLimit: 512,
      });
      demo.node.addDependency(deployment);
    }

    // CDK's BucketDeployment handler (a singleton Lambda that only runs during a deploy).
    // Its role and runtime are generated by CDK; findings are acknowledged on that role and
    // function only, each narrowed to the exact finding.
    const deployOnly =
      "BucketDeployment handler: runs only during `cdk deploy`, never on user traffic. ";
    acknowledge(deployment.handlerRole, [
      {
        id: "AwsSolutions-IAM4",
        findings: [
          "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
        ],
        reason: deployOnly + "CDK attaches the basic execution policy for its own CloudWatch logs.",
      },
      {
        id: "AwsSolutions-IAM5",
        findings: [
          "Action::s3:GetBucket*",
          "Action::s3:GetObject*",
          "Action::s3:List*",
          "Action::s3:Abort*",
          "Action::s3:DeleteObject*",
          // The bootstrap asset bucket; spelled with a literal partition when cdk.json's
          // enablePartitionLiterals is on (real synth), with the token otherwise (unit tests).
          `Resource::arn:aws:s3:::cdk-hnb659fds-assets-<AWS::AccountId>-${this.region}/*`,
          `Resource::arn:<AWS::Partition>:s3:::cdk-hnb659fds-assets-<AWS::AccountId>-${this.region}/*`,
          "Resource::<SiteE53D7754.Arn>/*",
          "Resource::*",
        ],
        reason:
          deployOnly +
          "CDK grants read on the bootstrap asset bucket and write/prune on the site bucket only; " +
          "Resource::* is cloudfront:CreateInvalidation/GetInvalidation for the cache flush.",
      },
    ]);
    const handlerFn = this.node.children.find((c) =>
      c.node.id.startsWith("Custom::CDKBucketDeployment"),
    );
    if (handlerFn !== undefined)
      acknowledge(handlerFn, [
        {
          id: "AwsSolutions-L1",
          reason:
            deployOnly +
            "Its runtime is pinned by the aws-cdk-lib version; upgrading CDK upgrades it.",
        },
      ]);
  }
}
