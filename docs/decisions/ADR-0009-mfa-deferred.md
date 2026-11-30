# ADR-0009: MFA off for the course release, flag-ready for commercial

- **Status:** Accepted (2026-10-28)
- **Relates to:** ADR-0001, ADR-0008

## Context
The ECE 513 spec requires account creation, login, and logout; it does not require MFA
and the rubric awards no points for it. TOTP enrollment/sign-in already exists in `web/`
(phase 2E). The team wants no unnecessary complexity in the school project.

## Decision
- Cognito user pool: `MfaConfiguration: OFF` for the course release. SRP sign-in and the
  password policy are unchanged. Cognito threat protection (paid Plus tier) is not enabled.
- The existing web TOTP code stays behind a runtime config flag `features.mfa` (default
  `false`); its UI paths and e2e cases are excluded while the flag is off. No new MFA work.
- After the course: switch the pool to `OPTIONAL` and set the flag (no migration).

## Consequences
- Accounts rely on password strength only. Impact is bounded by ADR-0007 (monitor-only:
  a compromised account can read data and suppress alert indicators, not harm a batch).
  Tracked in the threat model as a commercial-release item.
- To our understanding, Cognito allows OFF→OPTIONAL at any time, but **REQUIRED can be
  chosen only at pool creation**; mandatory MFA later means a new pool + user migration.
  Phase 2D must confirm against current AWS docs and note the result here.
- ADR-0008 deviation 1 shrinks to the auth flow only (MFA is off in both environments).
- **Note (2026-10-28, phase 2D-1, checked against current AWS documentation):** the
  creation-time-only understanding above is **not** supported by the current docs.
  The CloudFormation reference for `AWS::Cognito::UserPool` lists `MfaConfiguration`
  allowed values `OFF | ON | OPTIONAL` with *Update requires: No interruption*, and the
  Cognito Developer Guide ("Adding MFA to a user pool") names `MfaConfiguration` as a
  parameter of `CreateUserPool`, `UpdateUserPool` and `SetUserPoolMfaConfig` and lets an
  existing pool be edited to **Require MFA** in the console. So OFF → OPTIONAL → ON is an
  in-place change, no new pool or user migration. Caveats from the same pages: once MFA is
  required, every existing user gets an `MFA_SETUP` challenge at their next sign-in (the
  web app must handle it), and REQUIRED is not allowed while passwordless one-time-password
  first factors are enabled. Not yet verified empirically against a deployed pool (phase 3).
  Sources: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-cognito-userpool.html ·
  https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-mfa.html
