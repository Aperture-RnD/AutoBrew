# ADR-0008: Accepted deviations of the local stack from AWS

- **Status:** Accepted (2026-10-28)
- **Relates to:** ADR-0001 (stack), phase 2C (`docker-compose.yml`, `docs/local-dev.md`)

## Context
The local stack (phase 2C) stands in for AWS so backend and web work can proceed offline.
It mirrors the security model where the emulators allow it (mTLS, per-gateway topic ACLs
derived from the IoT policy, the same ingest validation, JWT-protected API). Three
emulator limits make it differ from AWS in ways that matter for security reviews.

## Decision
We accept these deviations **for local development only**, and keep each one from
reaching deployed code:

1. **cognito-local supports `USER_PASSWORD_AUTH`, not SRP, and its token-signing key is
   public** (bundled with the package). Locally the app client allows the password flow
   and MFA is off. Production keeps SRP only and (optional) TOTP MFA (phase 2D CDK).
   - The web app picks the auth flow from runtime config; production config validation
     must **reject** `USER_PASSWORD_AUTH` and any non-Cognito issuer.
   - Tokens from the local issuer are worthless outside the local stack, and the API's
     JWT verifier is configured per environment with an explicit issuer + JWKS URI, so a
     locally minted token can never verify in AWS.
2. **Oversize and malformed-topic messages are refused by the broker** (Mosquitto
   `max_packet_size` = `MAX_WIRE_PAYLOAD_BYTES`; the ACL), so they never reach the
   rule-bridge DLQ locally. In AWS, IoT Core enforces its own limits and the policy. The
   ingest core still checks size and topic shape (defense in depth), and its unit tests
   cover both paths.
3. **Gateway `status` messages are validated but not stored** until a storage contract
   exists (follow-up for phase 2D: connectivity history via `status`).

## Alternatives
- LocalStack Pro (paid; still emulated). Moto server (no Cognito user-pool parity for SRP).
- A personal AWS sandbox for auth only: most faithful, but breaks the offline goal; it is
  what phase 3 does anyway.

## Consequences
- The real SRP + MFA path is first exercised end to end in phase 3 (AWS dev deploy); the
  phase 3 checklist must include it.
- A config-validation test in `web/` (production rejects the password flow) and a JWT
  issuer test in `cloud/` (phase 2D) are required to keep deviation 1 local.
