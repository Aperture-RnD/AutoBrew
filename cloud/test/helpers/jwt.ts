// SPDX-License-Identifier: UNLICENSED
/**
 * Test-only JWT minting. The RSA key pair is generated AT RUNTIME (CLAUDE.md §1.1: no
 * key literals in fixtures) and lives only in memory for the test process.
 */
import { createSign, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";

/** A runtime-generated signing key and its public JWKS. */
export interface TestIssuer {
  kid: string;
  privateKey: KeyObject;
  jwks: { keys: Record<string, unknown>[] };
  /** Mints an RS256 JWT with `claims` (and any header overrides). */
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): string;
}

const b64u = (o: unknown): string => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");

/** Creates a fresh RSA-2048 issuer key. */
export function createTestIssuer(kid = `test-${randomUUID()}`): TestIssuer {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  const jwks = { keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] };
  return {
    kid,
    privateKey,
    jwks,
    sign(claims, header = {}) {
      const input = `${b64u({ alg: "RS256", typ: "JWT", kid, ...header })}.${b64u(claims)}`;
      const sig = createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url");
      return `${input}.${sig}`;
    },
  };
}

/** Claims of a Cognito-style access token for `sub`, valid for 1 h from `nowS`. */
export function accessClaims(
  o: { iss: string; sub: string; clientId: string; nowS?: number },
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = o.nowS ?? Math.floor(Date.now() / 1000);
  return {
    sub: o.sub,
    iss: o.iss,
    client_id: o.clientId,
    token_use: "access",
    scope: "aws.cognito.signin.user.admin",
    auth_time: now,
    iat: now,
    exp: now + 3600,
    jti: randomUUID(),
    username: o.sub,
    ...extra,
  };
}
