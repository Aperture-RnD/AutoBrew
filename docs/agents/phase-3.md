# Phase 3 — AWS deployment & milestone (target Nov 13 deploy, Nov 17 submission)

**Status:** not started · **Prereq (user):** AWS account with IAM Identity Center (SSO)
user, MFA, a **budget alarm**, and a named CLI profile; Claude never handles the credentials.

## Goal
Deploy the proven local system to AWS with no security regressions and submit the milestone
early for the +3 extra credit.

## Must read
`CLAUDE.md` · `docs/PLAN.md` milestone row · `cloud/` README · `docs/demo-checklist.md`.

## Owned paths
`cloud/` (deploy config only) · `tools/provision/` · `docs/deploy.md` · `README.md` (milestone section).

## Tasks
1. `cdk bootstrap` + `cdk deploy` of all stacks to a dev account/region (user runs or
   approves each deploy). CloudTrail and budget alarms on.
2. `tools/provision/`: create the gateway Thing, certificate (private key written **only**
   to `secrets/devices/<gatewayId>/`), attach the least-privilege policy; output the
   NVS flashing bundle. Document revocation/rotation.
3. Point the gateway at the IoT Core endpoint (stored in NVS, not source); verify the
   milestone flow end-to-end in AWS; web on CloudFront HTTPS.
4. Store the LLM key placeholder in Secrets Manager (empty until phase 4).
5. Milestone: README milestone section, ≤5-min video per demo checklist,
   `npm run package:submission` (scanned) → user uploads to D2L.

## Definition of done / Verification
- Real reading from a node visible on the deployed dashboard; DynamoDB records identify
  the node; all endpoints HTTPS-only; cdk-nag clean; secret scan of repo + archive clean.
- Cost estimate documented.
