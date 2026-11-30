# Phase 2D — Backend (Lambda handlers) & Infrastructure as Code

**Status:** 2D done. 2D-1 (2026-10-28): ADR-0010 contract, shared ingest core, handlers for every
route, local API server, CDK stacks (synth + cdk-nag clean). 2D-2 (2026-11-20): one shared HTTPS
policy + security headers for CloudFront and every local server (ADR-0011), cognito-local behind a
TLS proxy, HTTPS-only web dev/preview wired to the local backend, `features.mfa` (ADR-0009), local
Playwright e2e (`npm run test:e2e:local`), artifact secret scan clean on `cdk.out` / `web/dist`.
Next: phase 3 (AWS deploy).

## Goal
Production-shaped backend that runs identically on the local stack and on AWS, plus CDK
stacks that synthesize cleanly under cdk-nag (no deploy in this phase).

## Must read
`CLAUDE.md` · `docs/architecture.md` · `docs/api/openapi.yaml` · `shared/` ·
`docs/local-dev.md` · `docs/security/threat-model.md`.

## Owned paths
`cloud/` (excluding `cloud/local/rule-bridge` and `cloud/local/sim-gateway`, owned by 2C) —
including `cloud/local/api-server/`.

## Tasks
1. Hexagonal layout: `cloud/lambdas/core/` (pure business logic, no AWS imports),
   `adapters/aws/` and `adapters/local/` (DynamoDB, IoT publish, clock, IDs), thin handlers.
2. Endpoints per OpenAPI: claim/register node (claim code, constant-time compare,
   rate-limited, idempotent), list my nodes, node latest, node history (paginated, bounded
   time range), get/update auto-control settings, set mode (auto/manual), send command,
   get command status. **Ownership check on every node-scoped route** (BOLA defense).
3. Command path: validate with `shared/` → write `CMD#` record (pending, expiresAt) →
   publish to the node's `cmd` topic (QoS 1). Ack ingestion updates `CMD#` and `LATEST`.
   Status endpoint returns acked/reported state or `timeout`.
4. Auth: `aws-jwt-verify` against the configured issuer (cognito-local locally, Cognito in
   AWS); token use = access; required scopes; no trust in client-supplied user IDs.
5. `cloud/local/api-server/`: tiny HTTPS server (dev cert from `secrets/devca/`) mounting
   the same handlers with API-Gateway-shaped events; CORS allow-list = local web origin only.
6. CDK app (TypeScript, strict) stacks: `AuthStack` (Cognito: SRP, password policy, optional
   TOTP MFA, advanced security, no client secret for SPA), `DataStack` (DynamoDB, KMS CMK,
   PITR, TTL, deletion protection), `IotStack` (thing type, policy with
   `${iot:Connection.Thing.ThingName}`, topic rule → DynamoDB + ack/ingest Lambda, error
   action → SQS DLQ), `ApiStack` (REST API, Cognito authorizer, request validators, usage
   plan/throttling, access logs, WAF managed rules, per-function least-privilege roles),
   `WebStack` (private S3 + CloudFront OAC, response-headers policy: HSTS, CSP, frame
   deny, nosniff, referrer policy; TLS 1.2_2021; WAF), `AssistantStack` placeholder.
   `cdk-nag` AwsSolutions applied in `bin/`; every suppression has a reason.
7. Structured logging (Powertools for AWS Lambda), no PII/secrets; correlation IDs.

## Standards
OWASP ASVS L2 (V1, V2, V4, V5, V7, V13), OWASP API Top 10, AWS Well-Architected Security.

## Definition of done / Verification
- `npm test -w cloud` (unit: core logic incl. BOLA attempts, invalid commands, cross-node
  command isolation, expired commands; integration: against `npm run local:up`).
- `npx cdk synth` succeeds with zero unsuppressed cdk-nag errors.
- Local API: unauthenticated → 401; other user's node → 404/403 (uniform); valid command →
  simulator acks → status shows reported state.
- OpenAPI matches implemented routes (contract test).

## Handoff from 2C (2026-10-28)
- Move `cloud/local/rule-bridge/ingest-core.ts`, `dynamo-store.ts`, `memory-store.ts` and
  `cloud/local/seed/claim-code.ts` (scrypt N=16384, r=8, p=1) into the cloud core so the
  ingest Lambda and the local rule-bridge share one implementation; keep 2C's tests green.
- Mirror `cloud/local/table/table.ts` in CDK (GSI1 keys-only, TTL attribute `ttl`).
- JWT verification: per-environment issuer + JWKS URI (local values in
  `.docker-data/local-env.json`). Use a generic RSA/JWKS verifier locally; `aws-jwt-verify`
  for Cognito. Add the ADR-0008 test: a token from the local issuer fails in an AWS config.
- Publish commands as `svc.api` (the only identity allowed to write `cmd` topics); write
  `CMD#` as pending **before** publishing. Use `commandTtlS` and `redactCommandParams`;
  rate-limit `startPairing` (5 per 15 min per node); never log command request bodies.
- At ingest, dead-letter a gateway `applied` ack for a non-gateway command type.
- Gateway `status` storage (connectivity history) is open — propose a contract change via
  ADR if needed (ADR-0008 §3).
- Then wire `web/` to the local API + cognito-local (`USER_PASSWORD_AUTH` locally only,
  ADR-0008) with a production config test that rejects the password flow.

## Team decisions (2026-10-28) — these override earlier text in this brief
- **ADR-0009 MFA off:** `AuthStack` uses `MfaConfiguration: OFF` and no threat protection
  (ignore "optional TOTP MFA, advanced security" in task 6). Add a `features.mfa` runtime
  flag (default false) to `web/` config; hide TOTP UI paths and skip their e2e cases while
  off. Confirm against current AWS docs whether REQUIRED MFA is creation-time only and
  record the result in ADR-0009. Add the commercial-release MFA item to the threat model.
- **ADR-0010 gateway status:** implement the contract change (shared schemas/storage
  mapping, OpenAPI gateway summary on node detail, simulator compatibility), the
  `GW#id/STATUS` + `GW#id/EV#<ts>` (TTL 90 d) writes in the shared ingest core (local:
  status + Last Will), and in CDK an IoT Rule on `$aws/events/presence/+/+` as the
  online/offline source of truth. Ownership-scoped exposure only.
- **ADR-0011 local HTTPS parity:** HTTPS-only everywhere locally, no plain listener —
  web dev server (remove its HTTP fallback; fail closed with a `npm run devca` hint), local
  API, and cognito-local behind a pinned TLS proxy container. One shared definition of TLS
  policy + security headers used by CDK (CloudFront response headers policy, TLSv1.2_2021)
  and local servers; strict Host allow-list; tests that TLS 1.0/1.1 and plain HTTP fail and
  headers match. Update `docs/local-dev.md` with the one-time dev-CA trust step.
- **Broker rejections (oversize / bad topic):** keep rejecting. In CDK enable IoT Core
  logging for denied publishes and a CloudWatch alarm on them.

**Additional owned paths for this phase (because of the decisions above):** `shared/` and
`docs/api/` (ADR-0010 change only), `web/` (backend wiring, `features.mfa`, HTTPS dev
server), `tools/devca/`, `docker-compose.yml` (TLS proxy), `docs/local-dev.md`,
`docs/security/threat-model.md`, ADR-0009 consequence note.
