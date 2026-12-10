// SPDX-License-Identifier: UNLICENSED
/**
 * ADR-0011 parity: ONE definition of the HTTPS policy (cloud/infra/lib/http-security.ts)
 * drives CloudFront (CDK synth), the local API server and the cognito-local TLS proxy.
 *
 *  - The synthesized CloudFront response headers policy equals the shared production
 *    headers, and the local profile differs from it ONLY in CSP `connect-src`.
 *  - The custom-domain distribution uses TLSv1.2_2021 (= shared TLS policy).
 *  - The rendered nginx config carries exactly the shared headers and TLS settings.
 *  - The real local API server (HTTPS, throwaway dev PKI): every response carries the
 *    shared headers, unknown Host → 421, plain HTTP gets no response, TLS 1.0/1.1 and
 *    non-policy TLS 1.2 suites are refused (with positive controls).
 */
import { randomUUID } from "node:crypto";
import type { Server } from "node:https";
import type { AddressInfo } from "node:net";
import { App, Stack } from "aws-cdk-lib";
import { MockIntegration, RestApi } from "aws-cdk-lib/aws-apigateway";
import { Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CSP_PROFILES,
  TLS_POLICY,
  contentSecurityPolicy,
  nodeTlsOptions,
  parseCsp,
  securityHeaders,
} from "../lib/http-security.ts";
import { WebStack, cloudFrontTlsPolicy } from "../lib/web-stack.ts";
import {
  hostnameOf,
  isAllowedHost,
  localHttpsConfig,
  localSecurityHeaders,
  parseExtraHosts,
  parseWebOrigins,
} from "../../local/lib/local-https.ts";
import { createApiServer } from "../../local/api-server/server.ts";
import { renderProxyConfig } from "../../local/tls-proxy/render.ts";
import { createWorld } from "../../test/helpers/world.ts";
import {
  httpsFetch,
  isTlsRefusal,
  issueTestPki,
  legacyClient,
  legacyProtocolsAvailable,
  opensslAvailable,
  plainHttpProbe,
  tlsHandshake,
  type TestPki,
} from "../../test/helpers/tls-probe.ts";

const REGION = "us-east-1";

/** Synthesizes a WebStack (custom domain) in front of a stub REST API. */
function synthWeb(): Template {
  const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
  const env = { region: REGION };
  const apiStack = new Stack(app, "ApiStub", { env });
  const api = new RestApi(apiStack, "Api");
  api.root.addMethod("GET", new MockIntegration());
  const web = new WebStack(app, "Web", {
    env,
    api,
    edgeWaf: true,
    domainName: "app.example.test",
    // Built at runtime: no account-ID-shaped literal in the source (CLAUDE.md §1.1).
    certificateArn: `arn:aws:acm:${REGION}:${"0".repeat(12)}:certificate/${randomUUID()}`,
  });
  return Template.fromStack(web);
}

/** Converts a synthesized ResponseHeadersPolicyConfig back into lower-case headers. */
function headersFromPolicy(cfg: {
  SecurityHeadersConfig: {
    StrictTransportSecurity: {
      AccessControlMaxAgeSec: number;
      IncludeSubdomains: boolean;
      Preload: boolean;
    };
    ContentSecurityPolicy: { ContentSecurityPolicy: string };
    ContentTypeOptions: unknown;
    FrameOptions: { FrameOption: string };
    ReferrerPolicy: { ReferrerPolicy: string };
  };
  CustomHeadersConfig: { Items: { Header: string; Value: string }[] };
}): Record<string, string> {
  const s = cfg.SecurityHeadersConfig;
  const hsts = s.StrictTransportSecurity;
  return {
    "content-security-policy": s.ContentSecurityPolicy.ContentSecurityPolicy,
    "strict-transport-security": [
      `max-age=${String(hsts.AccessControlMaxAgeSec)}`,
      ...(hsts.IncludeSubdomains ? ["includeSubDomains"] : []),
      ...(hsts.Preload ? ["preload"] : []),
    ].join("; "),
    ...(s.ContentTypeOptions === undefined ? {} : { "x-content-type-options": "nosniff" }),
    "x-frame-options": s.FrameOptions.FrameOption,
    "referrer-policy": s.ReferrerPolicy.ReferrerPolicy,
    ...Object.fromEntries(
      cfg.CustomHeadersConfig.Items.map((i) => [i.Header.toLowerCase(), i.Value]),
    ),
  };
}

describe("shared definition → CloudFront (CDK synth)", () => {
  let t: Template;
  beforeAll(() => {
    t = synthWeb();
  }, 120_000);

  /** The synthesized response headers policy whose comment starts with `prefix`. */
  const policyNamed = (prefix: string) => {
    const policies = Object.values(t.findResources("AWS::CloudFront::ResponseHeadersPolicy")) as {
      Properties: {
        ResponseHeadersPolicyConfig: Parameters<typeof headersFromPolicy>[0] & { Comment: string };
      };
    }[];
    const policy = policies.find((p) =>
      p.Properties.ResponseHeadersPolicyConfig.Comment.startsWith(prefix),
    );
    if (policy === undefined) throw new Error(`no response headers policy "${prefix}"`);
    return headersFromPolicy(policy.Properties.ResponseHeadersPolicyConfig);
  };

  it("the response headers policy equals the shared production headers exactly", () => {
    expect(policyNamed("AutoBrew security headers")).toEqual(
      securityHeaders(CSP_PROFILES.production(REGION)),
    );
  });

  it("the /demo/* policy is production's except a CSP with no Cognito origin + the mock worker policy", () => {
    const demo = policyNamed("AutoBrew demo security headers");
    expect(demo).toEqual(securityHeaders(CSP_PROFILES.demo()));
    const prod = securityHeaders(CSP_PROFILES.production(REGION));
    const strip = (h: Record<string, string>) => {
      const rest = { ...h };
      delete rest["content-security-policy"];
      return rest;
    };
    expect(strip(demo)).toEqual(strip(prod));
    const d = parseCsp(demo["content-security-policy"] ?? "");
    const p = parseCsp(prod["content-security-policy"] ?? "");
    // The demo can reach nothing but its own origin (no identity provider, no other API).
    expect(d["connect-src"]).toBe("'self'");
    expect(d["trusted-types"]).toBe("default");
    for (const k of Object.keys(p))
      if (k !== "connect-src" && k !== "trusted-types") expect(d[k]).toBe(p[k]);
  });

  it("the local profile equals production except the CSP connect-src origins", () => {
    const prod = securityHeaders(CSP_PROFILES.production(REGION));
    const local = localSecurityHeaders();
    const strip = (h: Record<string, string>) => {
      const rest = { ...h };
      delete rest["content-security-policy"];
      return rest;
    };
    expect(strip(local)).toEqual(strip(prod));
    const p = parseCsp(prod["content-security-policy"] ?? "");
    const l = parseCsp(local["content-security-policy"] ?? "");
    expect(Object.keys(l)).toEqual(Object.keys(p));
    for (const k of Object.keys(p)) if (k !== "connect-src") expect(l[k]).toBe(p[k]);
    const c = localHttpsConfig();
    expect(l["connect-src"]).toBe(`'self' ${c.apiOrigin} ${c.cognitoOrigin}`);
    // Production stays same-origin plus the Cognito IdP (no local origins can leak in).
    expect(p["connect-src"]).toBe(`'self' https://cognito-idp.${REGION}.amazonaws.com`);
  });

  it("the custom-domain distribution uses the shared TLS policy (TLSv1.2_2021)", () => {
    expect(cloudFrontTlsPolicy()).toBe(TLS_POLICY.cloudFrontSecurityPolicy);
    const dist = JSON.stringify(t.findResources("AWS::CloudFront::Distribution"));
    expect(dist).toContain(`"MinimumProtocolVersion":"${TLS_POLICY.cloudFrontSecurityPolicy}"`);
  });
});

describe("CSP builder fails closed", () => {
  it("rejects wildcards, schemes, paths and unsafe sources", () => {
    const base = CSP_PROFILES.e2eMocks();
    for (const bad of [
      "*",
      "https:",
      "https://*.example.com",
      "https://a.test/path",
      "http://a.test",
    ]) {
      expect(() => contentSecurityPolicy({ ...base, connectSrc: [bad] })).toThrow();
    }
    expect(() => contentSecurityPolicy({ ...base, scriptSrcExtra: ["'unsafe-inline'"] })).toThrow();
    expect(() => contentSecurityPolicy({ ...base, scriptSrcExtra: ["'unsafe-eval'"] })).toThrow();
    expect(() => contentSecurityPolicy({ ...base, styleSrcExtra: ["*"] })).toThrow();
  });

  it("every profile keeps the non-negotiable directives", () => {
    const profiles = [
      CSP_PROFILES.production(REGION),
      CSP_PROFILES.local({ api: "https://localhost:8443", cognito: "https://localhost:9229" }),
      CSP_PROFILES.e2eMocks(),
      CSP_PROFILES.devServer({
        api: "https://localhost:8443",
        cognito: "https://localhost:9229",
        hmr: "wss://localhost:5173",
        preambleHash: "'sha256-AAAA'",
        mocks: false,
      }),
    ];
    for (const p of profiles) {
      const d = parseCsp(contentSecurityPolicy(p));
      expect(d["script-src"]).not.toContain("unsafe");
      expect(d["object-src"]).toBe("'none'");
      expect(d["frame-ancestors"]).toBe("'none'");
      expect(d["base-uri"]).toBe("'none'");
      expect(d["require-trusted-types-for"]).toBe("'script'");
    }
  });
});

describe("local HTTPS settings", () => {
  it("Host allow-list: loopback names (any port) and *.localhost extras only", () => {
    const allowed = ["localhost", "127.0.0.1", "[::1]", "app.localhost"];
    for (const ok of [
      "localhost",
      "localhost:8443",
      "LOCALHOST:1",
      "127.0.0.1:9229",
      "[::1]:5173",
      "app.localhost",
    ])
      expect(isAllowedHost(ok, allowed)).toBe(true);
    for (const bad of [
      undefined,
      "",
      "evil.example",
      "localhost.evil.example",
      "127.0.0.2",
      "localhost:80:80",
      "user@localhost",
    ])
      expect(isAllowedHost(bad, allowed)).toBe(false);
    expect(hostnameOf("[::1]:8443")).toBe("[::1]");
    expect(() => parseExtraHosts("evil.example")).toThrow();
    expect(parseExtraHosts("a.localhost, B.localhost")).toEqual(["a.localhost", "b.localhost"]);
  });

  it("CORS origins must be exact https origins", () => {
    for (const bad of [
      "*",
      "http://localhost:5173",
      "https://localhost:5173/",
      "https://*.localhost",
    ])
      expect(() => parseWebOrigins(bad)).toThrow();
    expect(parseWebOrigins("https://localhost:5173")).toEqual(["https://localhost:5173"]);
  });
});

describe("shared definition → cognito-local TLS proxy (nginx)", () => {
  const headers = localSecurityHeaders();
  const conf = renderProxyConfig({
    allowedHostnames: ["localhost", "127.0.0.1", "[::1]"],
    webOrigins: ["https://localhost:5173"],
    securityHeaders: headers,
  });

  it("sends exactly the shared headers on every response (always)", () => {
    const sent = [...conf.matchAll(/^\s*add_header (\S+) "([^"]*)" always;$/gm)].map((m) => [
      m[1],
      m[2],
    ]);
    expect(Object.fromEntries(sent)).toEqual(headers);
  });

  it("uses the shared TLS policy and refuses plain HTTP / unknown hosts", () => {
    expect(conf).toContain("ssl_protocols TLSv1.2 TLSv1.3;");
    expect(conf).toContain(`ssl_ciphers ${TLS_POLICY.tls12Ciphers.join(":")};`);
    expect(conf).toContain(`Ciphersuites ${TLS_POLICY.tls13Ciphersuites.join(":")};`);
    expect(conf).toContain(`ssl_ecdh_curve ${TLS_POLICY.groups.join(":")};`);
    expect(conf).toMatch(/error_page 497 = @plain_http;[\s\S]*return 444;/);
    expect(conf).toMatch(/if \(\$autobrew_host_ok = 0\) \{\s*return 421;/);
    expect(conf).not.toMatch(/listen \d+;/); // no plain listener
    expect(conf).not.toContain('"*"');
  });

  it("refuses values that could inject nginx directives", () => {
    expect(() =>
      renderProxyConfig({
        allowedHostnames: ['a"; return 200; "'],
        webOrigins: [],
        securityHeaders: {},
      }),
    ).toThrow();
  });
});

const withOpenssl = opensslAvailable() ? describe : describe.skip;

withOpenssl("local API server over real TLS (throwaway dev PKI)", () => {
  let pki: TestPki;
  let server: Server;
  let port: number;
  const security = localSecurityHeaders();

  beforeAll(async () => {
    pki = issueTestPki();
    const world = await createWorld();
    server = createApiServer(world.deps, {
      tls: { cert: pki.cert, key: pki.key },
      allowedOrigins: ["https://localhost:5173"],
      allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
      securityHeaders: security,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  }, 120_000);

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    pki.cleanup();
  });

  /** The shared headers, as a subset of a response's headers. */
  const expectShared = (h: Record<string, string>) => {
    for (const [k, v] of Object.entries(security)) expect(h[k], k).toBe(v);
  };

  it("every response carries the shared headers (401, preflight, 421)", async () => {
    const r = await httpsFetch(`https://localhost:${String(port)}/v1/nodes`, { ca: pki.ca });
    expect(r.status).toBe(401);
    expectShared(r.headers);
    const pre = await httpsFetch(`https://localhost:${String(port)}/v1/nodes`, {
      ca: pki.ca,
      method: "OPTIONS",
      headers: { origin: "https://localhost:5173", "access-control-request-method": "GET" },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe("https://localhost:5173");
    expectShared(pre.headers);
  });

  it("refuses an unknown Host with 421 before routing (DNS rebinding)", async () => {
    const r = await httpsFetch(`https://localhost:${String(port)}/v1/nodes`, {
      ca: pki.ca,
      headers: { host: `rebind.example:${String(port)}`, origin: "https://localhost:5173" },
    });
    expect(r.status).toBe(421);
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    expectShared(r.headers);
  });

  it("gives plain HTTP no response at all", async () => {
    const r = await plainHttpProbe("127.0.0.1", port);
    expect(r).toHaveProperty("closed");
  });

  it("negotiates only TLS 1.2/1.3 with policy suites", async () => {
    const t13 = await tlsHandshake("127.0.0.1", port, { ca: pki.ca });
    expect(t13).toMatchObject({ ok: true, protocol: "TLSv1.3" });
    const t12 = await tlsHandshake("127.0.0.1", port, { ca: pki.ca, maxVersion: "TLSv1.2" });
    expect(t12.ok).toBe(true);
    if (t12.ok) expect(TLS_POLICY.tls12Ciphers.map(String)).toContain(openSslName(t12.cipher));
    // A CBC suite that TLSv1.2_2021 excludes: refused even though the client offers only it.
    const cbc = await tlsHandshake("127.0.0.1", port, {
      ca: pki.ca,
      maxVersion: "TLSv1.2",
      ciphers: "ECDHE-ECDSA-AES128-SHA256",
    });
    expect(isTlsRefusal(cbc), JSON.stringify(cbc)).toBe(true);
    expect(nodeTlsOptions().minVersion).toBe("TLSv1.2");
  });

  it("refuses TLS 1.0 and 1.1 (positive control: this client can speak them)", async () => {
    const available = await legacyProtocolsAvailable(pki);
    for (const v of ["TLSv1", "TLSv1.1"] as const) {
      // If this Node/OpenSSL build could not offer the version at all, the refusal below
      // would prove nothing; the configured minimum above is then the evidence.
      expect(available[v], `${v} offered by this runtime`).toBe(true);
      const r = await tlsHandshake("127.0.0.1", port, legacyClient(v, pki.ca));
      expect(isTlsRefusal(r), `${v}: ${JSON.stringify(r)}`).toBe(true);
    }
  }, 30_000);
});

/** IANA → OpenSSL names for the TLS 1.2 suites in the policy. */
function openSslName(standard: string): string {
  const map: Record<string, string> = {
    TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256: "ECDHE-ECDSA-AES128-GCM-SHA256",
    TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256: "ECDHE-RSA-AES128-GCM-SHA256",
    TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384: "ECDHE-ECDSA-AES256-GCM-SHA384",
    TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384: "ECDHE-RSA-AES256-GCM-SHA384",
    TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256: "ECDHE-ECDSA-CHACHA20-POLY1305",
    TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256: "ECDHE-RSA-CHACHA20-POLY1305",
  };
  return map[standard] ?? standard;
}
