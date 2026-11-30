// SPDX-License-Identifier: UNLICENSED
/**
 * Per-environment JWT verification config (ADR-0008 deviation 1). The API verifies every
 * access token against an EXPLICIT issuer + JWKS URI for its environment:
 *  - `cognito`: an AWS Cognito user pool (issuer and JWKS URI derived from the pool ID by
 *    aws-jwt-verify's CognitoJwtVerifier — https only, AWS-owned host).
 *  - `jwks`: a generic issuer + JWKS URI, used ONLY for cognito-local, whose signing key
 *    is public. {@link assertDeployedAuthConfig} refuses it outside the local stack, so a
 *    token minted with that key can never verify in AWS.
 */

/** Cognito user pool ID, e.g. `eu-central-1_AbCdEf123`. */
export const COGNITO_POOL_ID_PATTERN = /^[a-z]{2}(?:-gov)?-[a-z]+-\d_[0-9A-Za-z]{1,55}$/;
/** App client ID (Cognito: 26 lower-case alphanumerics; cognito-local: similar). */
export const CLIENT_ID_PATTERN = /^[0-9a-z]{1,128}$/;

/** Scope every Cognito user-pool access token from SRP sign-in carries. */
export const DEFAULT_REQUIRED_SCOPE = "aws.cognito.signin.user.admin";

/** Verification config for one environment. */
export type AuthConfig =
  | { kind: "cognito"; userPoolId: string; clientId: string; requiredScope: string }
  | { kind: "jwks"; issuer: string; jwksUri: string; clientId: string; requiredScope: string };

/** Loopback hosts the local issuer may live on. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Validates the shape of any config (throws with a non-secret message). */
export function validateAuthConfig(c: AuthConfig): AuthConfig {
  if (!CLIENT_ID_PATTERN.test(c.clientId)) throw new Error("auth config: invalid clientId");
  if (c.requiredScope.length === 0) throw new Error("auth config: requiredScope is required");
  if (c.kind === "cognito") {
    if (!COGNITO_POOL_ID_PATTERN.test(c.userPoolId))
      throw new Error("auth config: invalid userPoolId");
    return c;
  }
  // The generic verifier exists for cognito-local only: loopback issuer and JWKS, both
  // over HTTPS (cognito-local sits behind the local TLS proxy, ADR-0011).
  const iss = new URL(c.issuer);
  const jwks = new URL(c.jwksUri);
  if (!LOOPBACK.has(iss.hostname) || !LOOPBACK.has(jwks.hostname)) {
    throw new Error("auth config: the generic JWKS verifier is for the local stack only");
  }
  if (iss.protocol !== "https:" || jwks.protocol !== "https:") {
    throw new Error("auth config: issuer and JWKS URI must use https");
  }
  return c;
}

/**
 * Deployed (AWS) environments accept ONLY the Cognito config: a generic issuer — in
 * particular cognito-local's, whose private key ships with the emulator — is refused at
 * cold start, before any request is served.
 */
export function assertDeployedAuthConfig(c: AuthConfig): AuthConfig & { kind: "cognito" } {
  if (c.kind !== "cognito")
    throw new Error("auth config: deployed APIs must verify against Cognito");
  validateAuthConfig(c);
  return c;
}
