/**
 * Node-side helpers for the e2e suite against the REAL local stack (ADR-0011): HTTPS to
 * the local API and the cognito-local TLS proxy, trusting ONLY the dev HTTPS CA (no TLS
 * verification is ever disabled), plus access to the git-ignored seed file.
 *
 * Credentials (demo password, claim codes, generated test passwords) are read or created
 * at runtime, kept in memory, never printed, and never written into test output (the
 * Playwright config turns traces, screenshots and videos off for this suite).
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const devcaDir = process.env.AUTOBREW_DEVCA_DIR ?? path.join(repoRoot, "secrets", "devca");
export const API = "https://localhost:8443/v1";
export const COGNITO = "https://localhost:9229";
export const NODE_A = "n-51a0000000000001";

/** The dev HTTPS root (what every local HTTPS server chains to). */
export function devCa(): Buffer {
  const p = path.join(devcaDir, "https-ca", "ca.crt");
  if (!existsSync(p)) throw new Error("dev HTTPS CA missing: run npm run local:up");
  return readFileSync(p);
}

/** Non-secret identifiers written by `npm run local:seed`. */
export function localEnv(): { cognito: { userPoolId: string; clientId: string } } {
  const p = path.join(
    process.env.AUTOBREW_LOCAL_DATA_DIR ?? path.join(repoRoot, ".docker-data"),
    "local-env.json",
  );
  if (!existsSync(p)) throw new Error(`${p} missing: run npm run local:up`);
  return JSON.parse(readFileSync(p, "utf8")) as {
    cognito: { userPoolId: string; clientId: string };
  };
}

/** The git-ignored seed secrets (demo login + claim codes). Never print the result. */
export function seedSecrets(): {
  demoUser: { email: string; password: string };
  claimCodes: Record<string, string>;
} {
  const p = path.join(
    process.env.AUTOBREW_LOCAL_SECRETS_DIR ?? path.join(repoRoot, "secrets", "local-dev"),
    "seed.json",
  );
  if (!existsSync(p)) throw new Error("secrets/local-dev/seed.json missing: run npm run local:up");
  return JSON.parse(readFileSync(p, "utf8")) as ReturnType<typeof seedSecrets>;
}

/** A throwaway password satisfying the local pool policy (≥ 16, upper, lower, digit, symbol). */
export function generatePassword(): string {
  return `E2e-${randomUUID()}-Aa9!`;
}

/** Minimal HTTPS JSON call trusting only the dev CA. */
export function httpsJson(
  url: string,
  o: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: unknown }> {
  const data = o.body === undefined ? undefined : JSON.stringify(o.body);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: o.method ?? "GET",
        ca: devCa(),
        minVersion: "TLSv1.2",
        timeout: 15_000,
        headers: {
          ...(data === undefined ? {} : { "content-type": "application/json" }),
          ...o.headers,
        },
      },
      (res) => {
        let s = "";
        res.on("data", (c: Buffer) => {
          s += c.toString("utf8");
        });
        res.on("end", () => {
          let body: unknown;
          try {
            body = s === "" ? null : (JSON.parse(s) as unknown);
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });
}

/** Signs in with cognito-local's password flow (through the TLS proxy); returns the access token. */
export async function accessToken(email: string, pw: string): Promise<string> {
  const r = await httpsJson(`${COGNITO}/`, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth",
    },
    body: {
      ClientId: localEnv().cognito.clientId,
      AuthFlow: "USER_PASSWORD_AUTH",
      AuthParameters: { USERNAME: email, PASSWORD: pw },
    },
  });
  const token = (r.body as { AuthenticationResult?: { AccessToken?: string } } | null)
    ?.AuthenticationResult?.AccessToken;
  if (r.status !== 200 || token === undefined)
    throw new Error(`sign-in failed (${String(r.status)})`);
  return token;
}

/** Calls the local API as the holder of `token`. */
export function api(method: string, p: string, token: string, body?: unknown) {
  return httpsJson(`${API}${p}`, { method, headers: { authorization: `Bearer ${token}` }, body });
}

/**
 * Confirms a self-registered account the way the email link would. cognito-local has no
 * mailer: it prints the code to its log, but buffers that output, so the code is not
 * reliably readable while the test waits. Its admin API (unauthenticated in the EMULATOR
 * only, reached through the TLS proxy) confirms the user instead. The confirm-code UI
 * itself is covered by the simulator e2e suite (e2e/auth.spec.ts).
 */
export async function adminConfirm(email: string): Promise<void> {
  const r = await httpsJson(`${COGNITO}/`, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.AdminConfirmSignUp",
    },
    body: { UserPoolId: localEnv().cognito.userPoolId, Username: email },
  });
  if (r.status !== 200) throw new Error(`AdminConfirmSignUp failed (${String(r.status)})`);
}
