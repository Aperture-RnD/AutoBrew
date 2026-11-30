// SPDX-License-Identifier: UNLICENSED
/**
 * Per-environment JWT verification (ADR-0008 deviation 1): a token minted by the LOCAL
 * issuer (cognito-local's key is public) must never verify under an AWS config, and
 * deployed config validation refuses the generic verifier outright.
 */
import { describe, expect, it } from "vitest";
import { CognitoTokenVerifier } from "../../lambdas/adapters/aws/cognito-verifier.ts";
import { JwksTokenVerifier } from "../../lambdas/adapters/local/jwks-verifier.ts";
import {
  DEFAULT_REQUIRED_SCOPE,
  assertDeployedAuthConfig,
  validateAuthConfig,
  type AuthConfig,
} from "../../lambdas/core/auth-config.ts";
import { accessClaims, createTestIssuer } from "../helpers/jwt.ts";

const SUB = "0a11ce00-0000-4000-8000-000000000001";
const LOCAL_ISSUER = "https://localhost:9229/local_AbC123";
const LOCAL: AuthConfig = {
  kind: "jwks",
  issuer: LOCAL_ISSUER,
  jwksUri: "https://localhost:9229/local_AbC123/.well-known/jwks.json",
  clientId: "localclient",
  requiredScope: DEFAULT_REQUIRED_SCOPE,
};
const AWS: AuthConfig = {
  kind: "cognito",
  userPoolId: "eu-central-1_AbCdEf123",
  clientId: "localclient",
  requiredScope: DEFAULT_REQUIRED_SCOPE,
};
const noNetwork = { fetch: () => Promise.reject(new Error("no network")) };

describe("ADR-0008: local tokens are worthless in AWS", () => {
  it("a token from the local issuer verifies locally but fails under the AWS (Cognito) config", async () => {
    const key = createTestIssuer();
    const token = key.sign(
      accessClaims({
        iss: LOCAL_ISSUER,
        sub: SUB,
        clientId: "localclient",
      }),
    );

    const local = new JwksTokenVerifier(LOCAL, noNetwork);
    local.cacheJwks(key.jwks as never);
    await expect(local.verifyAccessToken(token)).resolves.toEqual({ sub: SUB });

    // Even with the local key pre-seeded in its cache (worst case), the Cognito verifier
    // rejects the token: issuer must be https://cognito-idp.<region>.amazonaws.com/<pool>.
    const aws = new CognitoTokenVerifier(AWS);
    aws.cacheJwks(key.jwks as never);
    await expect(aws.verifyAccessToken(token)).rejects.toThrow();
  });

  it("a token claiming the Cognito issuer but signed with the local key fails (unknown key)", async () => {
    const local = createTestIssuer();
    const realPool = createTestIssuer();
    const iss = "https://cognito-idp.eu-central-1.amazonaws.com/eu-central-1_AbCdEf123";
    const forged = local.sign(accessClaims({ iss, sub: SUB, clientId: "localclient" }), {
      kid: realPool.kid,
    });
    const aws = new CognitoTokenVerifier(AWS);
    aws.cacheJwks(realPool.jwks as never);
    await expect(aws.verifyAccessToken(forged)).rejects.toThrow();
    // ...while a genuinely pool-signed token passes (positive control).
    const genuine = realPool.sign(accessClaims({ iss, sub: SUB, clientId: "localclient" }));
    await expect(aws.verifyAccessToken(genuine)).resolves.toEqual({ sub: SUB });
  });

  it("deployed config validation refuses the generic verifier and non-loopback local issuers", () => {
    expect(() => assertDeployedAuthConfig(LOCAL)).toThrow(/Cognito/);
    expect(() => new CognitoTokenVerifier(LOCAL)).toThrow();
    expect(() => validateAuthConfig({ ...LOCAL, issuer: "https://evil.example/pool" })).toThrow(
      /local stack only/,
    );
    expect(() => assertDeployedAuthConfig({ ...AWS, userPoolId: "local_AbC123" })).toThrow();
    // ADR-0011: the local issuer and JWKS are HTTPS (TLS proxy); plain http is refused.
    expect(() =>
      validateAuthConfig({ ...LOCAL, issuer: "http://localhost:9229/local_AbC123" }),
    ).toThrow(/https/);
    expect(() =>
      validateAuthConfig({
        ...LOCAL,
        jwksUri: "http://127.0.0.1:9229/local_AbC123/.well-known/jwks.json",
      }),
    ).toThrow(/https/);
    expect(assertDeployedAuthConfig(AWS).kind).toBe("cognito");
  });

  it("rejects ID tokens, other clients and missing scope with the generic verifier too", async () => {
    const key = createTestIssuer();
    const v = new JwksTokenVerifier(LOCAL, noNetwork);
    v.cacheJwks(key.jwks as never);
    const base = { iss: "https://localhost:9229/local_AbC123", sub: SUB, clientId: "localclient" };
    for (const extra of [
      { token_use: "id" },
      { client_id: "other" },
      { scope: "openid" },
      { sub: "not-a-uuid" },
    ]) {
      await expect(v.verifyAccessToken(key.sign(accessClaims(base, extra)))).rejects.toThrow();
    }
    await expect(
      v.verifyAccessToken(key.sign(accessClaims(base), { alg: "none" })),
    ).rejects.toThrow();
  });
});
