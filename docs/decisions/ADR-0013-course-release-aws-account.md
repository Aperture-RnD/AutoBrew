# ADR-0013: Course-release AWS account — single Region us-east-2, no CloudFront WAF

- **Status:** Accepted (2026-11-19)
- **Relates to:** ADR-0001 (stack), ADR-0011 (HTTPS parity), phase 3 (`docs/agents/phase-3.md`)

## Context
The team's AWS account uses the "new AWS experience": resources live in a project with a
single home Region (**us-east-2**), the console offers no Region switching, and IAM
Identity Center is unavailable unless the account is upgraded to a paid plan with
"advanced features". The CDK stacks from phase 2D assumed us-east-1 and attach a
CloudFront-scope AWS WAF web ACL, which AWS only allows in us-east-1. The course
requires HTTPS; it does not require an edge WAF.

## Decision
For the course release (milestone Nov 20, final Dec 14, server up through Dec 18):
1. Deploy every stack to **us-east-2**; the Region comes from CDK context, not code.
2. **Drop the CloudFront-scope WAF.** CloudFront still serves HTTPS only (HTTP→HTTPS
   redirect), with the shared response-headers policy (HSTS, CSP, frame DENY, nosniff,
   referrer policy) from ADR-0011. The API keeps its **regional** WAF (AWS managed common,
   known-bad-inputs and IP-reputation rule groups, per-IP and claim-route rate limits),
   API Gateway throttling and the Cognito authorizer, so the API remains protected even
   though `/v1/*` is reached through CloudFront.
3. **CLI auth uses `aws login`** (console-credential browser flow, temporary credentials
   with automatic refresh) under the profile `autobrew-dev`. No IAM users, no long-lived
   access keys.
4. Keep the project spend limit, configured high enough that it cannot stop the
   service before Dec 18; cost is tracked in phase 3.
5. The AWS Agent Toolkit is **not** installed (it would add a deploy-capable MCP server
   and append third-party rules to `CLAUDE.md`). All deploys stay human-approved `cdk`
   commands.

## Alternatives
- **Upgrade to a paid account with advanced features** (us-east-1, IAM Identity Center,
  edge WAF): the most faithful option; deferred to the commercial launch.
- **Long-lived IAM access keys** for the CLI: rejected (secret at rest on the laptop,
  conflicts with `CLAUDE.md` §1.1).
- **Cross-Region stack for the edge WAF**: impossible while the account is locked to one
  Region.

## Consequences
- The static site and the `/v1/*` path have no edge-level WAF filtering or edge rate
  limiting; abusive traffic reaches CloudFront → API Gateway and is filtered there by the
  regional WAF and throttles. The cdk-nag finding for the missing CloudFront WAF
  (`AwsSolutions-CFR2`) is acknowledged with a reference to this ADR.
- Threat model: record "no edge WAF" as an accepted course-release risk with this ADR as
  the mitigation plan.
- **Post-submission (commercial launch):** upgrade the account, restore the
  CloudFront-scope WAF in us-east-1, move human access to IAM Identity Center, add a
  custom domain with an ACM certificate and `TLSv1.2_2021`.
