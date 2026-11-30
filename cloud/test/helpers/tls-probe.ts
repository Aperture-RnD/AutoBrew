// SPDX-License-Identifier: UNLICENSED
/**
 * Probes for the ADR-0011 tests (local HTTPS parity): raw TLS handshakes with forced
 * protocol versions / cipher suites, a plain-HTTP request to a TLS port, and an HTTPS GET
 * that trusts ONLY a given CA. Verification is never disabled; the old-protocol client
 * lowers OpenSSL's security level on the CLIENT side only, so the refusal measured is the
 * server's.
 *
 * Also issues a throwaway dev PKI (name-constrained HTTPS root + localhost leaf) into an OS
 * temp dir with tools/devca, so unit tests need no files from secrets/.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer, type SecureVersion } from "node:tls";
import type { AddressInfo } from "node:net";
import { HTTPS_NAME_CONSTRAINTS, httpsSans } from "../../../tools/devca/src/devca.ts";
import { createOpenssl, resolveOpenssl } from "../../../tools/devca/src/openssl.ts";
import { ensureCa, ensureLeaf } from "../../../tools/devca/src/pki.ts";

/**
 * Result of one handshake attempt. `tcp` is true once the TCP connection was established,
 * so a refusal by the TLS layer can't be confused with "nothing listening" (ECONNREFUSED).
 */
export type HandshakeResult =
  | { ok: true; protocol: string | null; cipher: string }
  | { ok: false; error: string; tcp: boolean };

/** Options for {@link tlsHandshake}. */
export interface HandshakeOptions {
  ca: Buffer;
  minVersion?: SecureVersion;
  maxVersion?: SecureVersion;
  /** OpenSSL cipher list (TLS ≤ 1.2). */
  ciphers?: string;
  servername?: string;
}

/** Performs one TLS handshake against host:port and reports the negotiated parameters. */
export function tlsHandshake(
  host: string,
  port: number,
  o: HandshakeOptions,
): Promise<HandshakeResult> {
  return new Promise((resolve) => {
    const s = connect({
      host,
      port,
      ca: o.ca,
      servername: o.servername ?? "localhost",
      ...(o.minVersion === undefined ? {} : { minVersion: o.minVersion }),
      ...(o.maxVersion === undefined ? {} : { maxVersion: o.maxVersion }),
      ...(o.ciphers === undefined ? {} : { ciphers: o.ciphers }),
      timeout: 5_000,
    });
    let tcp = false;
    const done = (r: HandshakeResult): void => {
      s.destroy();
      resolve(r);
    };
    s.once("connect", () => {
      tcp = true;
    });
    s.once("secureConnect", () => {
      done({ ok: true, protocol: s.getProtocol(), cipher: s.getCipher().standardName });
    });
    s.once("error", (e: Error) => {
      done({ ok: false, error: e.message, tcp });
    });
    s.once("timeout", () => {
      done({ ok: false, error: "timeout", tcp });
    });
  });
}

/**
 * Client settings that can still offer TLS 1.0/1.1: OpenSSL 3 refuses them at security
 * level ≥ 1, so the client (only) drops to level 0.
 */
export function legacyClient(version: "TLSv1" | "TLSv1.1", ca: Buffer): HandshakeOptions {
  return { ca, minVersion: version, maxVersion: version, ciphers: "DEFAULT@SECLEVEL=0" };
}

/**
 * Positive control: a throwaway server that DOES accept TLS 1.0/1.1, proving the legacy
 * client really offers those versions in this Node/OpenSSL build (so a refusal elsewhere
 * is the server's policy). Returns null when this runtime cannot speak them at all.
 */
export async function legacyProtocolsAvailable(
  pki: TestPki,
): Promise<Record<"TLSv1" | "TLSv1.1", boolean>> {
  const server = createServer({
    cert: pki.cert,
    key: pki.key,
    minVersion: "TLSv1",
    ciphers: "DEFAULT@SECLEVEL=0",
  });
  server.on("secureConnection", (sock) => sock.end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const out = { TLSv1: false, "TLSv1.1": false };
    for (const v of ["TLSv1", "TLSv1.1"] as const) {
      const r = await tlsHandshake("127.0.0.1", port, legacyClient(v, pki.ca));
      out[v] = r.ok && r.protocol === v;
    }
    return out;
  } finally {
    await new Promise((r) => server.close(r));
  }
}

/**
 * Result of a plain-HTTP request sent to a (TLS) port: an HTTP status, the connection
 * closed after it was established (what a TLS-only server must do), or nothing listening.
 */
export type PlainHttpResult = { response: number } | { closed: string } | { refused: string };

/** Sends a plain-HTTP GET to host:port. A TLS-only server must never answer with content. */
export function plainHttpProbe(
  host: string,
  port: number,
  hostHeader = "localhost",
): Promise<PlainHttpResult> {
  return new Promise((resolve) => {
    let tcp = false;
    const req = httpRequest(
      { host, port, path: "/", method: "GET", headers: { host: hostHeader }, timeout: 5_000 },
      (res) => {
        res.resume();
        resolve({ response: res.statusCode ?? 0 });
      },
    );
    req.on("socket", (sock) => {
      sock.once("connect", () => {
        tcp = true;
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => {
      resolve(tcp ? { closed: e.message } : { refused: e.message });
    });
    req.end();
  });
}

/** Asserts a handshake failed at the TLS layer (TCP connected), not for lack of a listener. */
export function isTlsRefusal(r: HandshakeResult): boolean {
  return !r.ok && r.tcp;
}

/** HTTPS response summary. */
export interface HttpsResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** HTTPS request trusting only `ca`; header names in the result are lower-case. */
export function httpsFetch(
  url: string,
  o: { ca: Buffer; method?: string; headers?: Record<string, string>; body?: string },
): Promise<HttpsResult> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: o.method ?? "GET",
        ca: o.ca,
        // SNI + certificate check always use the URL's host, even when a test sends a
        // different (hostile) Host header.
        servername: new URL(url).hostname,
        minVersion: "TLSv1.2",
        headers: o.headers ?? {},
        timeout: 10_000,
      },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => {
          body += c.toString("utf8");
        });
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k] = v;
          }
          resolve({ status: res.statusCode ?? 0, headers, body });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(o.body);
  });
}

/** A throwaway HTTPS PKI (PEM buffers) issued by tools/devca. */
export interface TestPki {
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  cleanup: () => void;
}

/** True when openssl is available (the devca tests use the same gate). */
export function opensslAvailable(): boolean {
  try {
    resolveOpenssl();
    return true;
  } catch {
    return false;
  }
}

/** Issues a name-constrained root + ECDSA P-256 localhost leaf into a temp dir. */
export function issueTestPki(): TestPki {
  const dir = mkdtempSync(join(tmpdir(), "autobrew-https-test-"));
  const conf = join(dir, "empty.cnf");
  writeFileSync(conf, "");
  const ossl = createOpenssl(resolveOpenssl(), conf);
  const ca = { key: join(dir, "ca.key"), crt: join(dir, "ca.crt") };
  ensureCa(ossl, { ...ca, cn: "AutoBrew Test HTTPS CA", nameConstraints: HTTPS_NAME_CONSTRAINTS });
  const leaf = { key: join(dir, "leaf.key"), crt: join(dir, "leaf.crt") };
  ensureLeaf(ossl, { ca, ...leaf, cn: "localhost", sans: httpsSans(), usage: "server" });
  return {
    ca: readFileSync(ca.crt),
    cert: readFileSync(leaf.crt),
    key: readFileSync(leaf.key),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
