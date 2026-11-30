// SPDX-License-Identifier: UNLICENSED
/**
 * Generic RSA/JWKS access-token verifier for the LOCAL stack (cognito-local), built on
 * aws-jwt-verify's JwtVerifier with the same checks as Cognito: signature via the
 * JWKS, explicit issuer, expiry, `token_use = access`, `client_id`, required scope.
 *
 * cognito-local sits behind the local TLS proxy (ADR-0011), whose certificate comes from
 * the dev HTTPS CA, which isn't in Node's trust store; {@link LoopbackJwksFetcher} fetches
 * the JWKS over HTTPS from a loopback URL only, trusting exactly that CA (no verification
 * is ever disabled). The config is validated by `validateAuthConfig` (loopback + https
 * only) and deployed Lambdas refuse this kind of config entirely (ADR-0008).
 */
import { request } from "node:https";
import { JwtVerifier } from "aws-jwt-verify";
import { SimpleJwksCache, type Jwks } from "aws-jwt-verify/jwk";
import type { Fetcher } from "aws-jwt-verify/https";
import { UserSub } from "@autobrew/shared";
import { validateAuthConfig, type AuthConfig } from "../../core/auth-config.ts";
import type { Caller, TokenVerifier } from "../../core/ports.ts";

/** Largest JWKS document accepted. */
const MAX_JWKS_BYTES = 64 * 1024;

/**
 * Fetches a JWKS document over HTTPS from a loopback URL only (TLS 1.2+, bounded size,
 * short timeout, no redirects), verifying the server against `ca` (the dev HTTPS root).
 */
export class LoopbackJwksFetcher implements Fetcher {
  private readonly ca: Buffer | undefined;

  /** @param ca PEM root to trust (the dev HTTPS CA); undefined = Node's default roots */
  constructor(ca?: Buffer) {
    this.ca = ca;
  }

  /** Returns the response body; throws for non-loopback/non-https URLs or non-200 answers. */
  fetch(uri: string): Promise<ArrayBuffer> {
    const u = new URL(uri);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
      return Promise.reject(new Error("JWKS must be on loopback"));
    if (u.protocol !== "https:")
      return Promise.reject(new Error("JWKS must be fetched over https"));
    return new Promise((resolve, reject) => {
      const req = request(
        u,
        {
          method: "GET",
          minVersion: "TLSv1.2",
          timeout: 3_000,
          ...(this.ca === undefined ? {} : { ca: this.ca }),
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`JWKS fetch failed: ${String(res.statusCode)}`));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_JWKS_BYTES) {
              req.destroy(new Error("JWKS too large"));
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => {
            const buf = Buffer.concat(chunks);
            resolve(Uint8Array.from(buf).buffer);
          });
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new Error("JWKS fetch timed out")));
      req.on("error", reject);
      req.end();
    });
  }
}

/** TokenVerifier for a `jwks` config. */
export class JwksTokenVerifier implements TokenVerifier {
  private readonly verifier;

  /** @param config a `jwks` config (loopback issuer + JWKS URI) */
  constructor(config: AuthConfig, fetcher: Fetcher = new LoopbackJwksFetcher()) {
    const c = validateAuthConfig(config);
    if (c.kind !== "jwks") throw new Error("JwksTokenVerifier needs a jwks config");
    const clientId = c.clientId;
    this.verifier = JwtVerifier.create(
      {
        issuer: c.issuer,
        jwksUri: c.jwksUri,
        audience: null, // Cognito access tokens carry `client_id`, not `aud` (checked below)
        scope: c.requiredScope,
        customJwtCheck: ({ payload }) => {
          if (payload["token_use"] !== "access") throw new Error("not an access token");
          if (payload["client_id"] !== clientId) throw new Error("wrong client");
        },
      },
      { jwksCache: new SimpleJwksCache({ fetcher }) },
    );
  }

  /** Pre-seeds the JWKS cache (tests). */
  cacheJwks(jwks: Jwks): void {
    this.verifier.cacheJwks(jwks);
  }

  /** Verifies and returns the caller's `sub`. */
  async verifyAccessToken(token: string): Promise<Caller> {
    const payload = await this.verifier.verify(token);
    return { sub: UserSub.parse(payload.sub) };
  }
}
