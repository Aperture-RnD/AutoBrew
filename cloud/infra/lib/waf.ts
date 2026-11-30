// SPDX-License-Identifier: UNLICENSED
/** WAFv2 rule builders shared by the API (regional) and web (CloudFront) web ACLs. */
import type { CfnWebACL } from "aws-cdk-lib/aws-wafv2";

/** An AWS managed rule group, blocking (no count-only overrides). */
export function managedRule(name: string, priority: number): CfnWebACL.RuleProperty {
  return {
    name,
    priority,
    overrideAction: { none: {} },
    statement: { managedRuleGroupStatement: { vendorName: "AWS", name } },
    visibilityConfig: {
      cloudWatchMetricsEnabled: true,
      metricName: name,
      sampledRequestsEnabled: true,
    },
  };
}

/**
 * Per-source-IP rate limit over `windowS` seconds (60/120/300/600), optionally scoped to
 * one exact URI path.
 */
export function rateRule(
  name: string,
  priority: number,
  limit: number,
  windowS: 60 | 120 | 300 | 600,
  path?: string,
): CfnWebACL.RuleProperty {
  return {
    name,
    priority,
    action: { block: {} },
    statement: {
      rateBasedStatement: {
        limit,
        evaluationWindowSec: windowS,
        aggregateKeyType: "IP",
        ...(path === undefined
          ? {}
          : {
              scopeDownStatement: {
                byteMatchStatement: {
                  fieldToMatch: { uriPath: {} },
                  positionalConstraint: "EXACTLY",
                  searchString: path,
                  textTransformations: [{ priority: 0, type: "NONE" }],
                },
              },
            }),
      },
    },
    visibilityConfig: {
      cloudWatchMetricsEnabled: true,
      metricName: name,
      sampledRequestsEnabled: true,
    },
  };
}
