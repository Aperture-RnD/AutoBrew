// SPDX-License-Identifier: UNLICENSED
/**
 * THE single definition of AutoBrew's HTTPS policy (ADR-0011): TLS protocol/cipher policy
 * and browser security headers. Consumed by
 *  - the CDK WebStack (CloudFront response headers policy + `TLSv1.2_2021`),
 *  - the local API server (`cloud/local/api-server`),
 *  - the local TLS proxy in front of cognito-local (nginx config rendered from this file,
 *    `cloud/local/tls-proxy`),
 *  - the web dev server and preview servers (`web/vite.config.ts`, Node side only; nothing
 *    here is bundled into the browser).
 *
 * It lives next to web-stack.ts because production (CloudFront) is the authority the local
 * servers must mirror; it is pure TypeScript (no AWS or Node imports, erasable syntax only)
 * so Node, Vite and the CDK app can all load it directly.
 *
 * Environments differ ONLY in the CSP `connect-src` origins (production: same origin + the
 * Cognito IdP endpoint SRP needs; local: the local API and the cognito-local TLS proxy) and,
 * for the HMR dev server and the mock-backed e2e build, in the documented relaxations of
 * {@link CSP_PROFILES}. Every other header and every TLS setting is identical everywhere.
 */

/**
 * TLS policy. Mirrors CloudFront's `TLSv1.2_2021` security policy: TLS 1.2 minimum, AEAD
 * ECDHE suites only (no CBC, no RSA key exchange, no SHA-1), TLS 1.3 suites as standard.
 * Names are OpenSSL's (Node and nginx use OpenSSL).
 */
export const TLS_POLICY = {
  /** CloudFront viewer security policy (set on the distribution when a custom domain exists). */
  cloudFrontSecurityPolicy: "TLSv1.2_2021",
  /**
   * API Gateway REST security policy for the regional execute-api endpoint: TLS 1.2 + 1.3
   * (the regional default, TLS_1_0, still accepts TLS 1.0/1.1). Enhanced `SecurityPolicy_*`
   * policies need an endpoint access mode; BASIC first per AWS's migration guidance, STRICT
   * once CloudFront's origin requests are confirmed to pass its SNI host matching.
   * Checked 2026-11-30 (phase 5A): the API Gateway security-policy page says STRICT uses "SNI
   * host matching" for Regional endpoints and requires requests to come from the same
   * endpoint type, but says nothing about a CloudFront distribution in front of a Regional
   * API. Our RestApiOrigin sends SNI and Host = the execute-api domain (the origin request
   * policy forwards every viewer header except Host), which should match, but the docs don't
   * state it and a wrong guess takes the whole API down for about 15 minutes per change.
   * So BASIC stays until STRICT is tested on a separate stage (threat model, TB3).
   */
  apiGatewaySecurityPolicy: "SecurityPolicy_TLS13_1_2_2021_06",
  apiGatewayEndpointAccessMode: "BASIC",
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.3",
  /** TLS 1.2 cipher suites of TLSv1.2_2021, in preference order. */
  tls12Ciphers: [
    "ECDHE-ECDSA-AES128-GCM-SHA256",
    "ECDHE-RSA-AES128-GCM-SHA256",
    "ECDHE-ECDSA-AES256-GCM-SHA384",
    "ECDHE-RSA-AES256-GCM-SHA384",
    "ECDHE-ECDSA-CHACHA20-POLY1305",
    "ECDHE-RSA-CHACHA20-POLY1305",
  ],
  /** TLS 1.3 cipher suites (CloudFront supports exactly these three). */
  tls13Ciphersuites: [
    "TLS_AES_128_GCM_SHA256",
    "TLS_AES_256_GCM_SHA384",
    "TLS_CHACHA20_POLY1305_SHA256",
  ],
  /** Key-exchange groups. */
  groups: ["X25519", "prime256v1", "secp384r1"],
} as const;

/** Node `tls`/`https` server options implementing {@link TLS_POLICY}. */
export interface NodeTlsPolicyOptions {
  minVersion: "TLSv1.2";
  maxVersion: "TLSv1.3";
  /** Node's `ciphers` takes TLS 1.3 suite names and TLS 1.2 cipher names in one list. */
  ciphers: string;
  honorCipherOrder: true;
  ecdhCurve: string;
}

/** {@link TLS_POLICY} as Node TLS server options (spread into `https.createServer`). */
export function nodeTlsOptions(): NodeTlsPolicyOptions {
  return {
    minVersion: "TLSv1.2",
    maxVersion: "TLSv1.3",
    ciphers: [...TLS_POLICY.tls13Ciphersuites, ...TLS_POLICY.tls12Ciphers].join(":"),
    honorCipherOrder: true,
    ecdhCurve: TLS_POLICY.groups.join(":"),
  };
}

/** HSTS: two years, all subdomains, preload-eligible (browsers ignore it for localhost). */
export const HSTS: Readonly<{
  maxAgeSeconds: number;
  includeSubDomains: boolean;
  preload: boolean;
}> = { maxAgeSeconds: 63_072_000, includeSubDomains: true, preload: true };

/** `Referrer-Policy` value. */
export const REFERRER_POLICY = "no-referrer";

/** `Permissions-Policy`: the SPA uses none of these powerful features. */
export const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=()";

/** Inputs that may differ between environments (see {@link CSP_PROFILES}). */
export interface CspOptions {
  /** Extra `connect-src` origins (exact `https://host[:port]` origins; no wildcards). */
  connectSrc: readonly string[];
  /** Allowed Trusted Types policy names (`[]` → `'none'`). */
  trustedTypes: readonly string[];
  /** Add `upgrade-insecure-requests` (every HTTPS environment). */
  upgradeInsecureRequests: boolean;
  /** Extra `script-src` sources (dev server only: the React Refresh preamble hash). */
  scriptSrcExtra?: readonly string[];
  /** Extra `style-src` sources (dev server only: Vite injects CSS as `<style>` for HMR). */
  styleSrcExtra?: readonly string[];
}

/** The one origin the site may frame: YouTube's no-cookie embed player. */
export const YOUTUBE_EMBED_ORIGIN = "https://www.youtube-nocookie.com";

/** Allowed shapes for connect-src origins: https/wss origins, no wildcard, no path. */
const ORIGIN_PATTERN = /^(https|wss):\/\/[a-z0-9.-]+(:\d{1,5})?$/;
/** CSP source expressions that are never acceptable in any profile. */
const FORBIDDEN_SOURCES = ["'unsafe-eval'", "*", "http:", "https:", "data:", "blob:"];

/**
 * Builds the CSP header value. Throws on wildcard/scheme-only sources or anything that is
 * not an exact https/wss origin, so a misconfigured environment fails closed.
 */
export function contentSecurityPolicy(opts: CspOptions): string {
  for (const o of opts.connectSrc) {
    if (!ORIGIN_PATTERN.test(o)) throw new Error(`CSP connect-src must be an exact origin: ${o}`);
  }
  for (const s of [...(opts.scriptSrcExtra ?? []), ...(opts.styleSrcExtra ?? [])]) {
    if (FORBIDDEN_SOURCES.includes(s)) throw new Error(`CSP source not allowed: ${s}`);
  }
  if (opts.scriptSrcExtra?.includes("'unsafe-inline'"))
    throw new Error("CSP script-src may never allow 'unsafe-inline'");
  const tt = opts.trustedTypes.length > 0 ? opts.trustedTypes.join(" ") : "'none'";
  const directives = [
    "default-src 'self'",
    ["script-src 'self'", ...(opts.scriptSrcExtra ?? [])].join(" "),
    ["style-src 'self'", ...(opts.styleSrcExtra ?? [])].join(" "),
    "img-src 'self'",
    "font-src 'self'",
    ["connect-src 'self'", ...new Set(opts.connectSrc)].join(" "),
    "worker-src 'self'",
    // Only YouTube's privacy-enhanced player may be framed (the pitch and milestone videos
    // on the Home page); every other frame source falls back to nothing.
    `frame-src ${YOUTUBE_EMBED_ORIGIN}`,
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    `trusted-types ${tt}`,
  ];
  if (opts.upgradeInsecureRequests) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

/** The Cognito IdP endpoint the SPA calls for SRP sign-in in `region`. */
export function cognitoIdpOrigin(region: string): string {
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error(`invalid AWS region: ${region}`);
  return `https://cognito-idp.${region}.amazonaws.com`;
}

/**
 * The CSP profiles. Production is the reference; each other profile states exactly how it
 * differs (and why) so reviews and the header-parity tests can see the delta.
 */
export const CSP_PROFILES = {
  /** CloudFront: the API is same-origin (`/v1/*`); SRP sign-in talks to Cognito directly. */
  production: (region: string): CspOptions => ({
    connectSrc: [cognitoIdpOrigin(region)],
    trustedTypes: [],
    upgradeInsecureRequests: true,
  }),
  /**
   * Local stack (built app served over HTTPS by `vite preview --mode local`, the local API,
   * the cognito-local TLS proxy): production with the local API + cognito proxy origins in
   * connect-src instead of the AWS ones.
   */
  local: (origins: { api: string; cognito: string }): CspOptions => ({
    connectSrc: [origins.api, origins.cognito],
    trustedTypes: [],
    upgradeInsecureRequests: true,
  }),
  /**
   * Vite dev server with hot reload (never used for tests of the hardened build): local +
   * the HMR websocket, `'unsafe-inline'` STYLES only (Vite injects CSS as <style> elements),
   * and the hash of React Refresh's fixed inline preamble script. Scripts stay hash/self only.
   */
  devServer: (o: {
    api: string;
    cognito: string;
    hmr: string;
    preambleHash: string;
    mocks: boolean;
  }): CspOptions => ({
    connectSrc: [o.api, o.cognito, o.hmr],
    trustedTypes: o.mocks ? ["default"] : [],
    upgradeInsecureRequests: true,
    scriptSrcExtra: [o.preambleHash],
    styleSrcExtra: ["'unsafe-inline'"],
  }),
  /**
   * Mock-backed e2e build (`vite preview --mode e2e`, http://localhost, simulator API via
   * MSW in the page): no extra origins; the dev-only `default` Trusted Types policy that
   * admits exactly the MSW worker URL; no upgrade (that preview is plain loopback HTTP and
   * has no backend).
   */
  e2eMocks: (): CspOptions => ({
    connectSrc: [],
    trustedTypes: ["default"],
    upgradeInsecureRequests: false,
  }),
  /**
   * Public demo (CloudFront `/demo/*`, simulated data via MSW in the page): production minus
   * the Cognito origin (the demo signs in with the mock provider only, so it has no reason to
   * reach any identity provider), plus the `default` Trusted Types policy that admits
   * exactly the mock worker URL. Everything else is identical to production.
   */
  demo: (): CspOptions => ({
    connectSrc: [],
    trustedTypes: ["default"],
    upgradeInsecureRequests: true,
  }),
} as const;

/** Header names (lower-case, as Node exposes them) → values, CSP excluded. */
export function staticSecurityHeaders(): Record<string, string> {
  const hsts = [
    `max-age=${String(HSTS.maxAgeSeconds)}`,
    ...(HSTS.includeSubDomains ? ["includeSubDomains"] : []),
    ...(HSTS.preload ? ["preload"] : []),
  ].join("; ");
  return {
    "strict-transport-security": hsts,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": REFERRER_POLICY,
    "permissions-policy": PERMISSIONS_POLICY,
    "cross-origin-opener-policy": "same-origin",
  };
}

/** Every security header for a CSP built from `csp` (lower-case names). */
export function securityHeaders(csp: CspOptions): Record<string, string> {
  return { "content-security-policy": contentSecurityPolicy(csp), ...staticSecurityHeaders() };
}

/** Splits a CSP header into `directive → value` (for parity tests and reviews). */
export function parseCsp(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const t = part.trim();
    if (t === "") continue;
    const i = t.indexOf(" ");
    out[i < 0 ? t : t.slice(0, i)] = i < 0 ? "" : t.slice(i + 1);
  }
  return out;
}
