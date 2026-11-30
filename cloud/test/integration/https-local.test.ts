// SPDX-License-Identifier: UNLICENSED
/**
 * ADR-0011 against the RUNNING local stack (`npm run local:up`): cognito-local is reachable
 * only through its TLS proxy, which enforces the shared TLS policy and headers, the Host
 * allow-list and the CORS allow-list; plain HTTP gets no answer; and tokens minted through
 * it carry the HTTPS issuer that the local API verifies via the HTTPS JWKS (ADR-0008).
 *
 * The local API server's TLS behaviour is covered in infra/test/http-security.test.ts (it
 * runs the same server code on an ephemeral port without the stack).
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminSetUserPasswordCommand,
  InitiateAuthCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTokenVerifier, readLocalEnvFile } from "../../local/api-server/config.ts";
import { REPO_ROOT } from "../../local/lib/env.ts";
import {
  COGNITO_PROXY_PORT,
  localHttpsConfig,
  localSecurityHeaders,
  readDevHttpsCa,
} from "../../local/lib/local-https.ts";
import { generatePassword, localCognitoClient } from "../../local/seed/cognito.ts";
import {
  httpsFetch,
  isTlsRefusal,
  issueTestPki,
  legacyClient,
  legacyProtocolsAvailable,
  plainHttpProbe,
  tlsHandshake,
} from "../helpers/tls-probe.ts";

const env = readLocalEnvFile();
const ca = readDevHttpsCa();
const base = `https://localhost:${String(COGNITO_PROXY_PORT)}`;
const security = localSecurityHeaders();

/** Asserts every shared security header is present with its exact value. */
function expectShared(h: Record<string, string>): void {
  for (const [k, v] of Object.entries(security)) expect(h[k], k).toBe(v);
}

describe("cognito-local is reachable only through the TLS proxy", () => {
  it("the emulator publishes no host port; the proxy publishes loopback only", () => {
    const compose = ["compose", "-f", join(REPO_ROOT, "docker-compose.yml")];
    const cognito = spawnSync("docker", [...compose, "port", "cognito", "9229"], {
      encoding: "utf8",
      windowsHide: true,
    });
    // `compose port` prints "" or ":0" for an unpublished port.
    expect(cognito.stdout.trim()).toMatch(/^(:0)?$/);
    const proxy = spawnSync("docker", [...compose, "port", "tls-proxy", "8443"], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(proxy.stdout.trim()).toBe(`127.0.0.1:${String(COGNITO_PROXY_PORT)}`);
  });

  it("local-env.json names the HTTPS issuer and JWKS (ADR-0008 / ADR-0011)", () => {
    expect(env.cognito.endpoint).toBe(localHttpsConfig().cognitoOrigin);
    expect(env.cognito.issuer).toBe(`${base}/${env.cognito.userPoolId}`);
    expect(env.cognito.jwksUri).toBe(`${base}/${env.cognito.userPoolId}/.well-known/jwks.json`);
  });
});

describe("TLS proxy (ADR-0011)", () => {
  it("gives plain HTTP no response at all", async () => {
    expect(await plainHttpProbe("127.0.0.1", COGNITO_PROXY_PORT)).toHaveProperty("closed");
  });

  it("refuses TLS 1.0/1.1 and non-policy TLS 1.2 suites (positive controls)", async () => {
    const pki = issueTestPki();
    try {
      const available = await legacyProtocolsAvailable(pki);
      for (const v of ["TLSv1", "TLSv1.1"] as const) {
        expect(available[v], `${v} offered by this runtime`).toBe(true);
        const r = await tlsHandshake("127.0.0.1", COGNITO_PROXY_PORT, legacyClient(v, ca));
        expect(isTlsRefusal(r), `${v}: ${JSON.stringify(r)}`).toBe(true);
      }
    } finally {
      pki.cleanup();
    }
    const cbc = await tlsHandshake("127.0.0.1", COGNITO_PROXY_PORT, {
      ca,
      maxVersion: "TLSv1.2",
      ciphers: "ECDHE-ECDSA-AES128-SHA256",
    });
    expect(isTlsRefusal(cbc), JSON.stringify(cbc)).toBe(true);
    expect(await tlsHandshake("127.0.0.1", COGNITO_PROXY_PORT, { ca })).toMatchObject({
      ok: true,
      protocol: "TLSv1.3",
    });
    expect(
      await tlsHandshake("127.0.0.1", COGNITO_PROXY_PORT, { ca, maxVersion: "TLSv1.2" }),
    ).toMatchObject({ ok: true, protocol: "TLSv1.2" });
  }, 60_000);

  it("sends exactly the shared security headers, also on errors", async () => {
    const ok = await httpsFetch(`${base}/health`, { ca });
    expect(ok.status).toBe(200);
    expectShared(ok.headers);
    expect(ok.headers["x-powered-by"]).toBeUndefined();
    const notAllowed = await httpsFetch(`${base}/health`, { ca, method: "DELETE" });
    expect(notAllowed.status).toBe(405);
    expectShared(notAllowed.headers);
  });

  it("refuses a foreign Host with 421 (DNS rebinding)", async () => {
    const r = await httpsFetch(`${base}/health`, { ca, headers: { host: "rebind.example" } });
    expect(r.status).toBe(421);
    expectShared(r.headers);
  });

  it("answers CORS only for the local web origin (the emulator's own CORS is stripped)", async () => {
    const [webOrigin] = localHttpsConfig().webOrigins;
    const pre = (origin: string) =>
      httpsFetch(`${base}/`, {
        ca,
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST" },
      });
    const good = await pre(webOrigin ?? "");
    expect(good.status).toBe(204);
    expect(good.headers["access-control-allow-origin"]).toBe(webOrigin);
    const evil = await pre("https://evil.example");
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
    const health = await httpsFetch(`${base}/health`, {
      ca,
      headers: { origin: "https://evil.example" },
    });
    expect(health.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("tokens through the proxy (ADR-0008)", () => {
  const email = `tls-${String(Date.now())}@itest.localhost`;
  const cog = localCognitoClient(env.cognito.endpoint);
  let token = "";

  beforeAll(async () => {
    const pw = generatePassword(); // runtime only, never written anywhere
    await cog.send(
      new AdminCreateUserCommand({
        UserPoolId: env.cognito.userPoolId,
        Username: email,
        MessageAction: "SUPPRESS",
        UserAttributes: [
          { Name: "email", Value: email },
          { Name: "email_verified", Value: "true" },
        ],
      }),
    );
    await cog.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: env.cognito.userPoolId,
        Username: email,
        Password: pw,
        Permanent: true,
      }),
    );
    const r = await cog.send(
      new InitiateAuthCommand({
        ClientId: env.cognito.clientId,
        AuthFlow: "USER_PASSWORD_AUTH",
        AuthParameters: { USERNAME: email, PASSWORD: pw },
      }),
    );
    token = r.AuthenticationResult?.AccessToken ?? "";
  });

  afterAll(async () => {
    await cog.send(
      new AdminDeleteUserCommand({ UserPoolId: env.cognito.userPoolId, Username: email }),
    );
  });

  it("carry the HTTPS issuer and verify via the HTTPS JWKS", async () => {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as { iss?: string; token_use?: string };
    expect(payload.iss).toBe(env.cognito.issuer);
    expect(payload.token_use).toBe("access");
    const caller = await localTokenVerifier(env).verifyAccessToken(token);
    expect(caller.sub).toMatch(/^[0-9a-f-]{36}$/);
  });
});
