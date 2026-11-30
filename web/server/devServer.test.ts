// @vitest-environment node
/**
 * ADR-0011 for the web dev server (the real vite.config.ts, started in-process with a
 * throwaway dev PKI): HTTPS only (no plain-HTTP fallback, fails closed without a cert),
 * TLS 1.0/1.1 and non-policy suites refused, the shared security headers, and Vite's Host
 * check. Also: the generated local-stack runtime config is accepted by dev-tools builds and
 * REJECTED by production validation (ADR-0008).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CSP_PROFILES,
  parseCsp,
  securityHeaders,
  staticSecurityHeaders,
} from "../../cloud/infra/lib/http-security.ts";
import {
  httpsFetch,
  isTlsRefusal,
  issueTestPki,
  legacyClient,
  opensslAvailable,
  plainHttpProbe,
  tlsHandshake,
  type TestPki,
} from "../../cloud/test/helpers/tls-probe.ts";
import { ConfigError, parseRuntimeConfig } from "../src/config/runtimeConfig";
import { MISSING_CERT_MESSAGE, devHttpsOptions, localRuntimeConfig } from "./devServer";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("fail closed without a certificate", () => {
  it("refuses to build HTTPS options and points to npm run devca", () => {
    const missing = path.join(tmpdir(), "autobrew-no-such-dir", "x.crt");
    expect(() =>
      devHttpsOptions({ AUTOBREW_DEV_TLS_CERT: missing, AUTOBREW_DEV_TLS_KEY: missing }),
    ).toThrow(MISSING_CERT_MESSAGE);
    expect(MISSING_CERT_MESSAGE).toMatch(/npm run devca/);
    expect(MISSING_CERT_MESSAGE).toMatch(/no plain-HTTP fallback/);
  });
});

describe("local-stack runtime config (vite --mode local-stack)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "autobrew-localenv-"));
    writeFileSync(
      path.join(dir, "local-env.json"),
      JSON.stringify({
        cognito: {
          endpoint: "https://localhost:9229",
          userPoolId: "local_AbC123",
          clientId: "localclient",
          issuer: "https://localhost:9229/local_AbC123",
        },
      }),
    );
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is valid for dev-tools builds and rejected by production validation", () => {
    const raw = localRuntimeConfig({ AUTOBREW_LOCAL_DATA_DIR: dir });
    expect(parseRuntimeConfig(raw, true)).toMatchObject({
      apiBaseUrl: "https://localhost:8443/v1",
      auth: { authFlow: "USER_PASSWORD_AUTH", userPoolEndpoint: "https://localhost:9229" },
      features: { mfa: false },
    });
    expect(() => parseRuntimeConfig(raw, false)).toThrow(ConfigError);
  });

  it("explains how to start the stack when local-env.json is missing", () => {
    expect(() => localRuntimeConfig({ AUTOBREW_LOCAL_DATA_DIR: path.join(dir, "nope") })).toThrow(
      /npm run local:up/,
    );
  });
});

/** A currently free loopback port. */
async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

const withOpenssl = opensslAvailable() ? describe : describe.skip;

withOpenssl("the real Vite dev server (vite.config.ts) over TLS", () => {
  let pki: TestPki;
  let dir: string;
  let vite: ViteDevServer;
  let port: number;
  /** The address Vite actually bound for "localhost" (127.0.0.1 or ::1). */
  let addr: string;

  beforeAll(async () => {
    pki = issueTestPki();
    dir = mkdtempSync(path.join(tmpdir(), "autobrew-vite-tls-"));
    writeFileSync(path.join(dir, "localhost.crt"), pki.cert);
    writeFileSync(path.join(dir, "localhost.key"), pki.key);
    process.env.AUTOBREW_DEV_TLS_CERT = path.join(dir, "localhost.crt");
    process.env.AUTOBREW_DEV_TLS_KEY = path.join(dir, "localhost.key");
    port = await freePort();
    // vite.config.ts skips TLS when it is merely loaded by Vitest; start it as `vite` would.
    const vitest = process.env.VITEST;
    delete process.env.VITEST;
    try {
      vite = await createServer({
        configFile: path.join(webRoot, "vite.config.ts"),
        root: webRoot,
        logLevel: "silent",
        server: { port, strictPort: true, hmr: false },
      });
      await vite.listen();
      addr = (vite.httpServer?.address() as AddressInfo).address;
    } finally {
      process.env.VITEST = vitest;
    }
  }, 120_000);

  afterAll(async () => {
    await vite.close();
    delete process.env.AUTOBREW_DEV_TLS_CERT;
    delete process.env.AUTOBREW_DEV_TLS_KEY;
    rmSync(dir, { recursive: true, force: true });
    pki.cleanup();
  });

  it("gives plain HTTP no response (no HTTP fallback)", async () => {
    expect(await plainHttpProbe(addr, port)).toHaveProperty("closed");
  });

  it("refuses TLS 1.0/1.1 and non-policy TLS 1.2 suites; accepts TLS 1.3", async () => {
    for (const v of ["TLSv1", "TLSv1.1"] as const) {
      const r = await tlsHandshake(addr, port, legacyClient(v, pki.ca));
      expect(isTlsRefusal(r), `${v}: ${JSON.stringify(r)}`).toBe(true);
    }
    const cbc = await tlsHandshake(addr, port, {
      ca: pki.ca,
      maxVersion: "TLSv1.2",
      ciphers: "ECDHE-ECDSA-AES128-SHA256",
    });
    expect(isTlsRefusal(cbc), JSON.stringify(cbc)).toBe(true);
    const t13 = await tlsHandshake(addr, port, { ca: pki.ca });
    expect(t13).toMatchObject({
      ok: true,
      protocol: "TLSv1.3",
    });
  });

  it("sends the shared headers; the CSP differs from the local profile only by HMR needs", async () => {
    const r = await httpsFetch(`https://localhost:${String(port)}/`, { ca: pki.ca });
    expect(r.status).toBe(200);
    for (const [k, v] of Object.entries(staticSecurityHeaders())) expect(r.headers[k], k).toBe(v);
    const dev = parseCsp(r.headers["content-security-policy"] ?? "");
    const local = parseCsp(
      securityHeaders(
        CSP_PROFILES.local({ api: "https://localhost:8443", cognito: "https://localhost:9229" }),
      )["content-security-policy"] ?? "",
    );
    expect(Object.keys(dev)).toEqual(Object.keys(local));
    const relaxed = new Set(["script-src", "style-src", "connect-src", "trusted-types"]);
    for (const k of Object.keys(local)) if (!relaxed.has(k)) expect(dev[k], k).toBe(local[k]);
    // Scripts: 'self' + exactly one hash (React Refresh preamble), never 'unsafe-*'.
    expect(dev["script-src"]).toMatch(/^'self' 'sha256-[A-Za-z0-9+/]+=*'$/);
    expect(dev["style-src"]).toBe("'self' 'unsafe-inline'");
    expect(dev["connect-src"]).toContain("wss://localhost:5173");
  });

  it("refuses a foreign Host header (DNS rebinding)", async () => {
    const r = await httpsFetch(`https://localhost:${String(port)}/`, {
      ca: pki.ca,
      headers: { host: "rebind.example" },
    });
    expect(r.status).toBe(421);
  });
});
