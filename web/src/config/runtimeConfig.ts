/**
 * Runtime configuration, loaded from `/config.json` at startup.
 *
 * Everything here is PUBLIC and non-secret (API base URL, Cognito pool and app-client IDs,
 * feature flags). It is fetched at runtime rather than baked into `VITE_*` variables so one
 * build can be promoted between environments, and so no value ever looks like a build-time
 * secret (CLAUDE.md §1.1). The file is validated strictly: unknown keys are rejected.
 *
 * Backends: `mocks: true` (dev-tools builds only) serves the simulator through MSW; otherwise
 * the app calls `apiBaseUrl` with Cognito tokens. Auth flows (ADR-0008): production uses SRP
 * against an AWS Cognito issuer ONLY; the password flow exists solely for cognito-local
 * (behind its loopback TLS proxy) in dev-tools builds.
 */
import { z } from "zod";

/** AWS region, e.g. `us-east-1`. */
const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
/** AWS user pool ID: `<region>_<id>`. */
const AWS_POOL_ID = /^[a-z]{2}(-[a-z]+)+-\d_[A-Za-z0-9]{1,64}$/;
/** cognito-local user pool ID: `local_<id>`. */
const LOCAL_POOL_ID = /^local_[A-Za-z0-9]{1,64}$/;

/** Cognito user pool settings (all public identifiers). */
const CognitoAuthConfig = z.strictObject({
  provider: z.literal("cognito"),
  /** AWS region, or `local` for cognito-local. */
  region: z.string().regex(/^([a-z]{2}(-[a-z]+)+-\d|local)$/, "invalid region"),
  userPoolId: z
    .string()
    .refine((v) => AWS_POOL_ID.test(v) || LOCAL_POOL_ID.test(v), "invalid user pool ID"),
  userPoolClientId: z.string().regex(/^[a-z0-9]{1,128}$/, "invalid app client ID"),
  /** Endpoint override: cognito-local's TLS proxy during development. Never in production. */
  userPoolEndpoint: z.url().optional(),
  /**
   * Sign-in flow. `USER_SRP_AUTH` (default, production); `USER_PASSWORD_AUTH` only for
   * cognito-local, which has no SRP (ADR-0008 deviation 1).
   */
  authFlow: z.enum(["USER_SRP_AUTH", "USER_PASSWORD_AUTH"]).optional(),
});

/** Dev-only mock identity provider (rejected by production builds, see below). */
const MockAuthConfig = z.strictObject({ provider: z.literal("mock") });

/** Runtime feature flags (default off). */
const Features = z.strictObject({
  /**
   * TOTP MFA UI (enrolment on the account page, the code step at sign-in). Off for the
   * course release (ADR-0009: the user pool has MFA OFF); turn on together with the pool.
   */
  mfa: z.boolean().optional(),
});

const RuntimeConfigSchema = z.strictObject({
  /** Base URL of the REST API including the version prefix, e.g. `https://api.example.com/v1`. */
  apiBaseUrl: z.string().min(1).max(512),
  auth: z.discriminatedUnion("provider", [CognitoAuthConfig, MockAuthConfig]),
  /** Dev-tools builds only: serve the API from in-browser MSW mocks. */
  mocks: z.boolean().optional(),
  features: Features.optional(),
});

/** Feature flags with defaults applied. */
export interface FeatureFlags {
  readonly mfa: boolean;
}

export type RuntimeConfig = Omit<z.infer<typeof RuntimeConfigSchema>, "features"> & {
  readonly features: FeatureFlags;
};
export type CognitoAuthSettings = z.infer<typeof CognitoAuthConfig>;

/** Defaults for every flag: off. */
export const DEFAULT_FEATURES: FeatureFlags = { mfa: false };

/** Raised when config.json is missing, malformed, or asks for something this build forbids. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** True for a loopback host (the local stack's TLS endpoints). */
function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

/** The Cognito IdP endpoint (and issuer origin) for an AWS region. */
export function cognitoIdpEndpoint(region: string): string {
  return `https://cognito-idp.${region}.amazonaws.com`;
}

/**
 * The token issuer this config trusts: `<endpoint>/<userPoolId>`. In AWS that is
 * `https://cognito-idp.<region>.amazonaws.com/<pool>`; locally the cognito-local TLS proxy.
 */
export function cognitoIssuer(auth: CognitoAuthSettings): string {
  const endpoint = (auth.userPoolEndpoint ?? cognitoIdpEndpoint(auth.region)).replace(/\/+$/, "");
  return `${endpoint}/${auth.userPoolId}`;
}

/**
 * Production (no dev tools) accepts only a real AWS Cognito issuer with SRP:
 * an AWS region, a pool in that region, no endpoint override other than the region's own
 * Cognito endpoint, and never the password flow (ADR-0008).
 */
function assertProductionCognito(auth: CognitoAuthSettings): void {
  if (auth.authFlow === "USER_PASSWORD_AUTH") {
    throw new ConfigError("USER_PASSWORD_AUTH is not allowed in production (SRP only)");
  }
  if (!AWS_REGION.test(auth.region) || !auth.userPoolId.startsWith(`${auth.region}_`)) {
    throw new ConfigError("auth must name an AWS Cognito user pool in its region");
  }
  if (
    auth.userPoolEndpoint !== undefined &&
    auth.userPoolEndpoint.replace(/\/+$/, "") !== cognitoIdpEndpoint(auth.region)
  ) {
    throw new ConfigError("auth issuer must be AWS Cognito (no endpoint override)");
  }
  const issuer = new URL(cognitoIssuer(auth));
  if (
    issuer.protocol !== "https:" ||
    issuer.hostname !== `cognito-idp.${auth.region}.amazonaws.com`
  ) {
    throw new ConfigError("auth issuer must be AWS Cognito");
  }
}

/**
 * Dev-tools builds may also use cognito-local, but only over HTTPS on loopback (its TLS
 * proxy, ADR-0011), and the password flow only against that local endpoint, never AWS.
 */
function assertDevCognito(auth: CognitoAuthSettings): void {
  if (auth.userPoolEndpoint === undefined) {
    if (auth.authFlow === "USER_PASSWORD_AUTH")
      throw new ConfigError("USER_PASSWORD_AUTH is only for the local cognito endpoint");
    assertProductionCognito(auth);
    return;
  }
  let url: URL;
  try {
    url = new URL(auth.userPoolEndpoint);
  } catch {
    throw new ConfigError("userPoolEndpoint is not a valid URL");
  }
  if (url.protocol !== "https:" || !isLoopback(url) || url.pathname !== "/" || url.search) {
    throw new ConfigError("userPoolEndpoint must be the local https:// TLS proxy origin");
  }
  if (auth.region !== "local" || !LOCAL_POOL_ID.test(auth.userPoolId)) {
    throw new ConfigError("a local userPoolEndpoint needs region 'local' and a local_ pool");
  }
}

/**
 * Validates a parsed config object. Production builds (`devTools === false`) require HTTPS
 * for the API, an AWS Cognito issuer with SRP only, and refuse mock auth / mocks, so a
 * misconfigured deployment fails closed instead of silently running with weaker auth.
 * Dev-tools builds are HTTPS-only too (ADR-0011); only the mock backend may be relative.
 */
export function parseRuntimeConfig(raw: unknown, devTools: boolean): RuntimeConfig {
  const parsed = RuntimeConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(
      `config.json is invalid: ${parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`,
    );
  }
  const { features, ...cfg } = parsed.data;
  const relative = cfg.apiBaseUrl.startsWith("/") && !cfg.apiBaseUrl.startsWith("//");
  if (relative) {
    if (!devTools) throw new ConfigError("apiBaseUrl must be an absolute https:// URL");
  } else {
    let url: URL;
    try {
      url = new URL(cfg.apiBaseUrl);
    } catch {
      throw new ConfigError("apiBaseUrl is not a valid URL");
    }
    if (url.protocol !== "https:") throw new ConfigError("apiBaseUrl must use HTTPS");
    if (url.username || url.password || url.search || url.hash) {
      throw new ConfigError("apiBaseUrl must not contain credentials, a query, or a fragment");
    }
  }
  if (!devTools && (cfg.auth.provider === "mock" || cfg.mocks === true)) {
    throw new ConfigError("mock auth and mock data are not available in production builds");
  }
  if (cfg.auth.provider === "cognito") {
    if (devTools) assertDevCognito(cfg.auth);
    else assertProductionCognito(cfg.auth);
  }
  return {
    ...cfg,
    apiBaseUrl: cfg.apiBaseUrl.replace(/\/+$/, ""),
    features: { mfa: features?.mfa ?? DEFAULT_FEATURES.mfa },
  };
}

/** Fetches and validates `config.json` next to the app (same origin, never cached). */
export async function loadRuntimeConfig(
  fetchImpl: typeof fetch = fetch,
  url = "/config.json",
): Promise<RuntimeConfig> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
  } catch {
    throw new ConfigError("Could not load the app configuration (network error).");
  }
  if (!res.ok) throw new ConfigError(`Could not load the app configuration (HTTP ${res.status}).`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ConfigError("The app configuration is not valid JSON.");
  }
  return parseRuntimeConfig(body, __AUTOBREW_DEV_TOOLS__);
}
