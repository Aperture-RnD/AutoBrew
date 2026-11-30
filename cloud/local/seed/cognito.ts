// SPDX-License-Identifier: UNLICENSED
/**
 * Idempotent cognito-local bootstrap: user pool, public app client (no secret) and the
 * demo user. Mirrors what phase 2D's CDK auth stack must create in AWS, with the
 * documented local deviation that cognito-local only implements USER_PASSWORD_AUTH
 * (AWS: SRP). The client allows both so the same web code path can select the flow by
 * environment; in AWS only ALLOW_USER_SRP_AUTH + ALLOW_REFRESH_TOKEN_AUTH are enabled.
 */
import {
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  CreateUserPoolClientCommand,
  CreateUserPoolCommand,
  ListUserPoolClientsCommand,
  ListUserPoolsCommand,
  UserNotFoundException,
  type TimeUnitsType,
} from "@aws-sdk/client-cognito-identity-provider";
import { randomBytes, randomInt } from "node:crypto";
import { Agent } from "node:https";
import { assertLoopbackEndpoint } from "../lib/dynamo.ts";
import { LOCAL_PLACEHOLDER_CREDENTIALS } from "../lib/env.ts";
import { readDevHttpsCa } from "../lib/local-https.ts";

export const POOL_NAME = "autobrew-local";
export const CLIENT_NAME = "autobrew-web-local";

/** Session lifetimes: short-lived access/ID tokens, 1-day refresh (same as planned for AWS). */
const MINUTES: TimeUnitsType = "minutes";
const DAYS: TimeUnitsType = "days";

/**
 * Cognito client for cognito-local through its TLS proxy (loopback + https only; the
 * placeholder creds are ignored by the emulator). The server certificate is verified
 * against the dev HTTPS CA only: TLS verification is never disabled.
 */
export function localCognitoClient(
  endpoint: string,
  ca: Buffer = readDevHttpsCa(),
): CognitoIdentityProviderClient {
  assertLoopbackEndpoint(endpoint);
  if (new URL(endpoint).protocol !== "https:")
    throw new Error(`cognito-local must be reached over https (TLS proxy): ${endpoint}`);
  return new CognitoIdentityProviderClient({
    endpoint,
    region: "local",
    credentials: LOCAL_PLACEHOLDER_CREDENTIALS,
    requestHandler: { httpsAgent: new Agent({ ca, minVersion: "TLSv1.2", keepAlive: true }) },
  });
}

/**
 * A random password satisfying the pool policy (≥ 16 chars, upper, lower, digit,
 * symbol). 18 random bytes as base64url ≈ 144 bits, plus one of each required class.
 */
export function generatePassword(): string {
  const pick = (s: string): string => s.charAt(randomInt(s.length));
  return [
    randomBytes(18).toString("base64url"),
    pick("ABCDEFGHJKMNPQRSTUVWXYZ"),
    pick("abcdefghijkmnpqrstuvwxyz"),
    pick("23456789"),
    pick("!#%+-.=?^_"),
  ].join("");
}

/** Finds or creates the user pool (email as username, strong password policy). */
export async function ensureUserPool(c: CognitoIdentityProviderClient): Promise<string> {
  const pools = await c.send(new ListUserPoolsCommand({ MaxResults: 60 }));
  const found = pools.UserPools?.find((p) => p.Name === POOL_NAME)?.Id;
  if (found !== undefined) return found;
  const created = await c.send(
    new CreateUserPoolCommand({
      PoolName: POOL_NAME,
      UsernameAttributes: ["email"],
      AutoVerifiedAttributes: ["email"],
      Policies: {
        PasswordPolicy: {
          MinimumLength: 16,
          RequireUppercase: true,
          RequireLowercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
          TemporaryPasswordValidityDays: 1,
        },
      },
      // cognito-local supports only SMS MFA; TOTP MFA is exercised against AWS (phase 3).
      MfaConfiguration: "OFF",
    }),
  );
  const id = created.UserPool?.Id;
  if (id === undefined) throw new Error("cognito-local returned no pool id");
  return id;
}

/** Finds or creates the public SPA client (no secret). */
export async function ensureAppClient(
  c: CognitoIdentityProviderClient,
  poolId: string,
): Promise<string> {
  const list = await c.send(new ListUserPoolClientsCommand({ UserPoolId: poolId, MaxResults: 60 }));
  const found = list.UserPoolClients?.find((x) => x.ClientName === CLIENT_NAME)?.ClientId;
  if (found !== undefined) return found;
  const created = await c.send(
    new CreateUserPoolClientCommand({
      UserPoolId: poolId,
      ClientName: CLIENT_NAME,
      GenerateSecret: false, // public client: a secret in a SPA would ship to every browser
      ExplicitAuthFlows: [
        "ALLOW_USER_SRP_AUTH",
        "ALLOW_USER_PASSWORD_AUTH",
        "ALLOW_REFRESH_TOKEN_AUTH",
      ],
      PreventUserExistenceErrors: "ENABLED",
      AccessTokenValidity: 60,
      IdTokenValidity: 60,
      RefreshTokenValidity: 1,
      TokenValidityUnits: { AccessToken: MINUTES, IdToken: MINUTES, RefreshToken: DAYS },
    }),
  );
  const id = created.UserPoolClient?.ClientId;
  if (id === undefined) throw new Error("cognito-local returned no client id");
  return id;
}

/** Reads the `sub` attribute of a user, or undefined if the user doesn't exist. */
async function getSub(
  c: CognitoIdentityProviderClient,
  poolId: string,
  username: string,
): Promise<string | undefined> {
  try {
    const u = await c.send(new AdminGetUserCommand({ UserPoolId: poolId, Username: username }));
    return u.UserAttributes?.find((a) => a.Name === "sub")?.Value;
  } catch (err) {
    if (
      err instanceof UserNotFoundException ||
      (err as { name?: string }).name === "UserNotFoundException"
    )
      return undefined;
    throw err;
  }
}

/**
 * Ensures the demo user exists with a permanent password. The password is (re)set when
 * the user is created (e.g. after `local:reset` wiped cognito-local) or when `force` is
 * true (a new password was just generated); otherwise the existing one stays.
 */
export async function ensureDemoUser(
  c: CognitoIdentityProviderClient,
  poolId: string,
  email: string,
  password: string,
  force: boolean,
): Promise<{ sub: string; created: boolean }> {
  let sub = await getSub(c, poolId, email);
  const created = sub === undefined;
  if (created) {
    await c.send(
      new AdminCreateUserCommand({
        UserPoolId: poolId,
        Username: email,
        MessageAction: "SUPPRESS",
        UserAttributes: [
          { Name: "email", Value: email },
          { Name: "email_verified", Value: "true" },
        ],
      }),
    );
    sub = await getSub(c, poolId, email);
  }
  if (sub === undefined) throw new Error("demo user has no sub");
  if (created || force) {
    await c.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: poolId,
        Username: email,
        Password: password,
        Permanent: true,
      }),
    );
  }
  return { sub, created };
}
