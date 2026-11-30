import { describe, expect, it } from "vitest";
import { ConfigError, cognitoIssuer, parseRuntimeConfig } from "./runtimeConfig";

const cognito = {
  provider: "cognito",
  region: "us-west-2",
  userPoolId: "us-west-2_Example123",
  userPoolClientId: "exampleclientid",
};
/** The same pool ID moved to another region (pool/region mismatch). */
const otherRegionPool = cognito.userPoolId.replace("us-west-2", "eu-west-1");

/** The config `vite --mode local-stack` generates for the local stack (ADR-0008/0011). */
const local = {
  apiBaseUrl: "https://localhost:8443/v1",
  auth: {
    provider: "cognito",
    region: "local",
    userPoolId: "local_AbC123",
    userPoolClientId: "localclient",
    userPoolEndpoint: "https://localhost:9229",
    authFlow: "USER_PASSWORD_AUTH",
  },
  features: { mfa: false },
};

describe("parseRuntimeConfig", () => {
  it("accepts a production config with HTTPS and Cognito (SRP)", () => {
    const cfg = parseRuntimeConfig(
      { apiBaseUrl: "https://api.example.test/v1/", auth: cognito },
      false,
    );
    expect(cfg.apiBaseUrl).toBe("https://api.example.test/v1");
    expect(
      parseRuntimeConfig(
        { apiBaseUrl: "https://a.test/v1", auth: { ...cognito, authFlow: "USER_SRP_AUTH" } },
        false,
      ).auth,
    ).toMatchObject({ authFlow: "USER_SRP_AUTH" });
  });

  it("fails closed in production builds: no mock auth, no mocks, no plain HTTP, no relative API", () => {
    expect(() =>
      parseRuntimeConfig({ apiBaseUrl: "https://a.test/v1", auth: { provider: "mock" } }, false),
    ).toThrow(ConfigError);
    expect(() =>
      parseRuntimeConfig({ apiBaseUrl: "https://a.test/v1", auth: cognito, mocks: true }, false),
    ).toThrow(ConfigError);
    expect(() =>
      parseRuntimeConfig({ apiBaseUrl: "http://localhost:3000/v1", auth: cognito }, false),
    ).toThrow(ConfigError);
    expect(() => parseRuntimeConfig({ apiBaseUrl: "/api/v1", auth: cognito }, false)).toThrow(
      ConfigError,
    );
  });

  it("ADR-0008: production REJECTS the password flow (USER_PASSWORD_AUTH)", () => {
    expect(() =>
      parseRuntimeConfig(
        { apiBaseUrl: "https://a.test/v1", auth: { ...cognito, authFlow: "USER_PASSWORD_AUTH" } },
        false,
      ),
    ).toThrow(/USER_PASSWORD_AUTH/);
    // ...including the exact config the local stack uses.
    expect(() => parseRuntimeConfig(local, false)).toThrow(ConfigError);
  });

  it("ADR-0008: production REJECTS non-Cognito issuers", () => {
    const bad = [
      { ...cognito, userPoolEndpoint: "https://localhost:9229" }, // cognito-local
      { ...cognito, userPoolEndpoint: "https://idp.evil.example" },
      { ...cognito, userPoolEndpoint: "https://cognito-idp.eu-west-1.amazonaws.com" }, // other region
      { ...cognito, userPoolEndpoint: "http://cognito-idp.us-west-2.amazonaws.com" },
      { ...cognito, region: "local", userPoolId: local.auth.userPoolId },
      { ...cognito, userPoolId: otherRegionPool },
    ];
    for (const auth of bad) {
      expect(() => parseRuntimeConfig({ apiBaseUrl: "https://a.test/v1", auth }, false)).toThrow(
        ConfigError,
      );
    }
    // The region's own Cognito endpoint is the only allowed override.
    const ok = { ...cognito, userPoolEndpoint: "https://cognito-idp.us-west-2.amazonaws.com" };
    const cfg = parseRuntimeConfig({ apiBaseUrl: "https://a.test/v1", auth: ok }, false);
    expect(cfg.auth.provider === "cognito" && cognitoIssuer(cfg.auth)).toBe(
      `https://cognito-idp.us-west-2.amazonaws.com/${cognito.userPoolId}`,
    );
  });

  it("dev-tools builds accept cognito-local only over HTTPS on loopback, password flow only there", () => {
    const cfg = parseRuntimeConfig(local, true);
    expect(cfg.auth).toMatchObject({ authFlow: "USER_PASSWORD_AUTH", region: "local" });
    expect(cfg.auth.provider === "cognito" && cognitoIssuer(cfg.auth)).toBe(
      `https://localhost:9229/${local.auth.userPoolId}`,
    );
    const withAuth = (auth: Record<string, unknown>) => ({
      ...local,
      auth: { ...local.auth, ...auth },
    });
    for (const bad of [
      withAuth({ userPoolEndpoint: "http://localhost:9229" }), // ADR-0011: HTTPS only
      withAuth({ userPoolEndpoint: "https://cognito.evil.example" }),
      withAuth({ userPoolEndpoint: "https://localhost:9229/some/path" }),
      withAuth({ region: cognito.region }),
      withAuth({ userPoolId: cognito.userPoolId }),
    ]) {
      expect(() => parseRuntimeConfig(bad, true)).toThrow(ConfigError);
    }
    // The password flow against real Cognito is refused even in dev-tools builds.
    expect(() =>
      parseRuntimeConfig(
        { apiBaseUrl: "https://a.test/v1", auth: { ...cognito, authFlow: "USER_PASSWORD_AUTH" } },
        true,
      ),
    ).toThrow(/USER_PASSWORD_AUTH/);
  });

  it("is HTTPS-only everywhere (ADR-0011); relative paths only for dev-tools mocks", () => {
    expect(
      parseRuntimeConfig({ apiBaseUrl: "/api/v1", auth: { provider: "mock" }, mocks: true }, true)
        .mocks,
    ).toBe(true);
    for (const apiBaseUrl of ["http://localhost:8443/v1", "http://evil.test/v1"]) {
      expect(() => parseRuntimeConfig({ ...local, apiBaseUrl }, true)).toThrow(ConfigError);
    }
  });

  it("rejects unknown keys, credentials in URLs and protocol-relative URLs", () => {
    expect(() =>
      parseRuntimeConfig({ apiBaseUrl: "https://a.test/v1", auth: cognito, apiKey: "x" }, false),
    ).toThrow(ConfigError);
    expect(() =>
      parseRuntimeConfig({ apiBaseUrl: "https://u:p@a.test/v1", auth: cognito }, false),
    ).toThrow(ConfigError);
    expect(() => parseRuntimeConfig({ apiBaseUrl: "//a.test/v1", auth: cognito }, true)).toThrow(
      ConfigError,
    );
    expect(() =>
      parseRuntimeConfig({ ...local, features: { mfa: false, beta: true } }, true),
    ).toThrow(ConfigError);
  });

  it("features default to off; features.mfa can be turned on", () => {
    expect(
      parseRuntimeConfig({ apiBaseUrl: "https://a.test/v1", auth: cognito }, false).features,
    ).toEqual({ mfa: false });
    expect(
      parseRuntimeConfig(
        { apiBaseUrl: "https://a.test/v1", auth: cognito, features: { mfa: true } },
        false,
      ).features.mfa,
    ).toBe(true);
  });
});
