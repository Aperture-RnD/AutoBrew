// SPDX-License-Identifier: UNLICENSED
/**
 * Access-token verification against an AWS Cognito user pool with aws-jwt-verify:
 * RS256 signature via the pool's JWKS (https://cognito-idp.<region>.amazonaws.com/<pool>
 * /.well-known/jwks.json, cached), issuer = that pool, `token_use = access`, `client_id`
 * = our SPA client, not expired, required scope present. API Gateway's Cognito authorizer
 * checks the same token first; this is the second, independent check (defense in depth).
 */
import { CognitoJwtVerifier } from "aws-jwt-verify";
import type { Jwks } from "aws-jwt-verify/jwk";
import { UserSub } from "@autobrew/shared";
import type { AuthConfig } from "../../core/auth-config.ts";
import { assertDeployedAuthConfig } from "../../core/auth-config.ts";
import type { Caller, TokenVerifier } from "../../core/ports.ts";

/** TokenVerifier backed by CognitoJwtVerifier. */
export class CognitoTokenVerifier implements TokenVerifier {
  private readonly verifier;

  /** @param config must be a `cognito` config (anything else throws: ADR-0008) */
  constructor(config: AuthConfig) {
    const c = assertDeployedAuthConfig(config);
    this.verifier = CognitoJwtVerifier.create({
      userPoolId: c.userPoolId,
      tokenUse: "access",
      clientId: c.clientId,
      scope: c.requiredScope,
    });
  }

  /** Pre-seeds the JWKS cache (tests; avoids network). */
  cacheJwks(jwks: Jwks): void {
    this.verifier.cacheJwks(jwks);
  }

  /** Verifies and returns the caller's `sub` (must be a Cognito UUID). */
  async verifyAccessToken(token: string): Promise<Caller> {
    const payload = await this.verifier.verify(token);
    return { sub: UserSub.parse(payload.sub) };
  }
}
