// SPDX-License-Identifier: UNLICENSED
/**
 * Dev CA tests. They issue a throwaway PKI into an OS temp dir (outside the repo), so no
 * key material is ever created inside the working tree by the test suite.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertSafeOutDir,
  brokerSans,
  HTTPS_NAME_CONSTRAINTS,
  httpsSans,
  REPO_ROOT,
  runDevca,
  type DevcaOptions,
} from "../src/devca.ts";
import { devcaLayout } from "../src/layout.ts";
import { createOpenssl, resolveOpenssl, type Openssl } from "../src/openssl.ts";
import {
  assertCommonName,
  assertSan,
  ensureCa,
  ensureLeaf,
  inspectCert,
  sanKey,
  verifies,
} from "../src/pki.ts";

let opensslBin: string | undefined;
try {
  opensslBin = resolveOpenssl();
} catch {
  opensslBin = undefined;
}
const withOpenssl = opensslBin === undefined ? describe.skip : describe;

describe("input validation", () => {
  it("accepts device IDs, service IDs and simple names as CN", () => {
    expect(() => {
      assertCommonName("gw-a1b2c3d4e5f6");
    }).not.toThrow();
    expect(() => {
      assertCommonName("svc.rule-bridge");
    }).not.toThrow();
    expect(() => {
      assertCommonName("AutoBrew Local MQTT CA");
    }).not.toThrow();
  });

  it("rejects CNs that could inject openssl config or MQTT wildcards", () => {
    for (const bad of ["gw-a\nCN = evil", "gw/+/#", "a=b", "x".repeat(65), ""]) {
      expect(() => {
        assertCommonName(bad);
      }).toThrow();
    }
  });

  it("rejects malformed SANs", () => {
    expect(() => {
      assertSan({ type: "DNS", value: "bad name" });
    }).toThrow();
    expect(() => {
      assertSan({ type: "IP", value: "300.1.1.1" });
    }).toThrow();
    expect(() => {
      assertSan({ type: "DNS", value: "localhost, DNS:evil.com" });
    }).toThrow();
  });

  it("compares SAN sets independent of order and IPv6 spelling", () => {
    expect(
      sanKey([
        { type: "IP", value: "::1" },
        { type: "DNS", value: "localhost" },
      ]),
    ).toBe(
      sanKey([
        { type: "DNS", value: "LOCALHOST" },
        { type: "IP", value: "0:0:0:0:0:0:0:1" },
      ]),
    );
  });

  it("always includes loopback and compose names in broker SANs", () => {
    const k = sanKey(brokerSans(["192.168.1.20"], []));
    for (const s of ["DNS:localhost", "DNS:mosquitto", "IP:127.0.0.1", "IP:192.168.1.20"])
      expect(k).toContain(s);
  });
});

describe("output directory guard", () => {
  it("refuses tracked locations inside the repo", () => {
    expect(() => {
      assertSafeOutDir(join(REPO_ROOT, "tools", "devca", "out"));
    }).toThrow(/outside secrets/);
    expect(() => {
      assertSafeOutDir(REPO_ROOT);
    }).toThrow();
  });

  it("accepts the git-ignored secrets/devca and dirs outside the repo", () => {
    expect(() => {
      assertSafeOutDir(join(REPO_ROOT, "secrets", "devca"));
    }).not.toThrow();
    expect(() => {
      assertSafeOutDir(join(tmpdir(), "anything"));
    }).not.toThrow();
  });
});

withOpenssl("issuing a PKI (openssl)", () => {
  let out: string;
  let ossl: Openssl;
  const base = (): DevcaOptions => ({
    out,
    gateways: ["gw-a0000000000a", "gw-b0000000000b"],
    lanIps: ["192.168.50.10"],
    extraDns: [],
    forceLeaves: false,
    rotateCa: false,
    log: () => undefined,
  });

  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), "autobrew-devca-test-"));
    const conf = join(out, "empty.cnf");
    writeFileSync(conf, "");
    ossl = createOpenssl(opensslBin ?? "openssl", conf);
  });
  afterAll(() => {
    rmSync(out, { recursive: true, force: true });
  });

  it("creates everything on the first run and keeps it on the second (idempotent)", () => {
    const first = runDevca(base());
    expect(first.results.every((r) => r.result.action === "created")).toBe(true);
    const second = runDevca(base());
    expect(second.results.map((r) => r.result.action)).toEqual(second.results.map(() => "kept"));
    // Same fingerprints = nothing was silently re-issued.
    expect(second.results.map((r) => r.result.info.sha256)).toEqual(
      first.results.map((r) => r.result.info.sha256),
    );
  }, 60_000);

  it("issues gateway certs with CN = gatewayId that are client-only", () => {
    const L = devcaLayout(out);
    const gw = L.identity("gw-a0000000000a");
    expect(inspectCert(ossl, gw.crt).subjectCn).toBe("gw-a0000000000a");
    expect(verifies(ossl, L.mqttCa.crt, gw.crt, "sslclient")).toBe(true);
    expect(verifies(ossl, L.mqttCa.crt, gw.crt, "sslserver")).toBe(false);
    // Not trusted by the HTTPS root: the two PKIs are separate.
    expect(verifies(ossl, L.httpsCa.crt, gw.crt, "sslclient")).toBe(false);
  });

  it("issues the TLS proxy its own HTTPS server cert (localhost, loopback) from the HTTPS CA", () => {
    const L = devcaLayout(out);
    expect(verifies(ossl, L.httpsCa.crt, L.tlsProxy.crt, "sslserver")).toBe(true);
    // Never trusted by the MQTT root, and a different key than the API/web leaf.
    expect(verifies(ossl, L.mqttCa.crt, L.tlsProxy.crt, "sslserver")).toBe(false);
    const info = inspectCert(ossl, L.tlsProxy.crt);
    expect(info.sans).toEqual(
      expect.arrayContaining([
        { type: "DNS", value: "localhost" },
        { type: "IP", value: "127.0.0.1" },
      ]),
    );
    expect(info.sha256).not.toBe(inspectCert(ossl, L.https.crt).sha256);
  });

  it("only accepts *.localhost names as extra HTTPS SANs", () => {
    expect(httpsSans(["app.localhost"])).toContainEqual({ type: "DNS", value: "app.localhost" });
    expect(() => httpsSans(["example.com"])).toThrow(/localhost/);
    expect(() => httpsSans(["localhost.example.com"])).toThrow(/localhost/);
  });

  it("re-issues only the broker cert when the LAN IP changes, reusing its key", () => {
    const before = runDevca(base());
    const after = runDevca({ ...base(), lanIps: ["10.0.0.7"] });
    const changed = after.results.filter((r) => r.result.action !== "kept").map((r) => r.name);
    expect(changed).toEqual(["mosquitto/server"]);
    const sans = after.results.find((r) => r.name === "mosquitto/server")?.result.info.sans ?? [];
    expect(sans).toContainEqual({ type: "IP", value: "10.0.0.7" });
    expect(before.results.length).toBe(after.results.length);
  }, 60_000);

  it("name-constrains the HTTPS CA: a leaf for a public name fails verification", () => {
    const dir = mkdtempSync(join(tmpdir(), "autobrew-devca-nc-"));
    try {
      const ca = { key: join(dir, "ca.key"), crt: join(dir, "ca.crt") };
      ensureCa(ossl, { ...ca, cn: "NC Test CA", nameConstraints: HTTPS_NAME_CONSTRAINTS });
      expect(() =>
        ensureLeaf(ossl, {
          ca,
          key: join(dir, "evil.key"),
          crt: join(dir, "evil.crt"),
          cn: "example.com",
          sans: [{ type: "DNS", value: "example.com" }],
          usage: "server",
        }),
      ).toThrow(/failed verification/);
      const ok = ensureLeaf(ossl, {
        ca,
        key: join(dir, "ok.key"),
        crt: join(dir, "ok.crt"),
        cn: "localhost",
        sans: [
          { type: "DNS", value: "app.localhost" },
          { type: "IP", value: "127.0.0.1" },
        ],
        usage: "server",
      });
      expect(ok.action).toBe("created");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("re-issues leaves after a CA rotation", () => {
    const rotated = runDevca({ ...base(), rotateCa: true });
    expect(rotated.results.every((r) => r.result.action === "reissued")).toBe(true);
  }, 60_000);
});
