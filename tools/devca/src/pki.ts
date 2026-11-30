// SPDX-License-Identifier: UNLICENSED
/**
 * Certificate issuance primitives for the local dev PKI.
 *
 * Every function is idempotent: an existing cert is kept when it still verifies against
 * its CA, matches the requested subject/SANs/key, and is not about to expire. Otherwise
 * it is re-issued. Inputs that end up in openssl config files (CNs, SANs) are validated
 * against strict allowlists first, so a crafted ID can't inject config directives.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Openssl } from "./openssl.ts";

/** Gateway/node ID alphabet; mirrors `DEVICE_ID_PATTERN` in shared/src/ids.ts. */
export const DEVICE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30})[a-z0-9]$/;
/**
 * Local service identities (`svc.<name>`). The `.` is outside the device ID alphabet, so a
 * service identity can never collide with, or be mistaken for, a gateway ID in an ACL
 * `%u` pattern or a topic.
 */
export const SERVICE_ID_PATTERN = /^svc\.[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** Conservative DNS name check for SAN entries (letters, digits, hyphen, dots). */
const DNS_NAME_PATTERN =
  /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
/** Safe characters for a distinguished-name value we generate ourselves. */
const DN_VALUE_PATTERN = /^[A-Za-z0-9 .-]{1,64}$/;

/** Days before expiry at which a leaf is proactively re-issued. */
export const RENEW_BEFORE_DAYS = 30;
/** Leaf validity. 397 days stays under the 398-day browser limit for TLS server certs. */
export const LEAF_DAYS = 397;
/** CA validity (dev only; rotate with `--rotate-ca`). */
export const CA_DAYS = 1825;

/** A subjectAltName entry. */
export type San = { type: "DNS"; value: string } | { type: "IP"; value: string };

/** Throws unless `san` is a syntactically valid DNS name or IP literal. */
export function assertSan(san: San): void {
  if (san.type === "DNS" && !DNS_NAME_PATTERN.test(san.value))
    throw new Error(`invalid DNS SAN: ${san.value}`);
  if (san.type === "IP" && isIP(san.value) === 0) throw new Error(`invalid IP SAN: ${san.value}`);
}

/** Throws unless `cn` is a device ID, a `svc.*` identity, or a simple DN-safe value. */
export function assertCommonName(cn: string): void {
  if (DEVICE_ID_PATTERN.test(cn) || SERVICE_ID_PATTERN.test(cn) || DN_VALUE_PATTERN.test(cn))
    return;
  throw new Error(`invalid common name: ${cn}`);
}

/** Normalizes an IP for comparison (openssl prints IPv6 in expanded upper-case hex). */
function normalizeIp(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  // Expand "::" and pad groups so "::1" and "0:0:0:0:0:0:0:1" compare equal.
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const h = head === "" ? [] : head.split(":");
  const t = tail === "" ? [] : tail.split(":");
  const fill = ip.includes("::") ? new Array<string>(8 - h.length - t.length).fill("0") : [];
  return [...h, ...fill, ...t].map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

/** Canonical, order-independent key for a SAN set. */
export function sanKey(sans: readonly San[]): string {
  return sans
    .map((s) => (s.type === "IP" ? `IP:${normalizeIp(s.value)}` : `DNS:${s.value.toLowerCase()}`))
    .sort()
    .join(",");
}

/** Renders SANs as an openssl `subjectAltName` value. */
function sanConfig(sans: readonly San[]): string {
  return sans.map((s) => `${s.type}:${s.value}`).join(", ");
}

/** Public facts about an issued certificate (safe to print and log). */
export interface CertInfo {
  subjectCn: string;
  issuerCn: string;
  notAfter: Date;
  sha256: string;
  sans: San[];
}

/** Reads public metadata of `crtPath` via openssl (certificates only, never keys). */
export function inspectCert(ossl: Openssl, crtPath: string): CertInfo {
  const out = ossl.run([
    "x509",
    "-in",
    crtPath,
    "-noout",
    "-subject",
    "-issuer",
    "-enddate",
    "-fingerprint",
    "-sha256",
    "-nameopt",
    "multiline,utf8,-esc_msb",
  ]);
  const cnAfter = (label: string): string => {
    const block = out.split(/\r?\n(?=\S)/).find((b) => b.startsWith(label)) ?? "";
    return /commonName\s*=\s*(.+)/.exec(block)?.[1]?.trim() ?? "";
  };
  const notAfterStr = /notAfter=(.+)/.exec(out)?.[1]?.trim() ?? "";
  const sha256 = /Fingerprint=([0-9A-F:]+)/i.exec(out)?.[1] ?? "";
  let sans: San[];
  try {
    const ext = ossl.run(["x509", "-in", crtPath, "-noout", "-ext", "subjectAltName"]);
    sans = [...ext.matchAll(/(DNS|IP Address):([^,\s]+)/g)].map((m) =>
      m[1] === "DNS"
        ? { type: "DNS" as const, value: m[2] ?? "" }
        : { type: "IP" as const, value: m[2] ?? "" },
    );
  } catch {
    sans = []; // no SAN extension (client certs)
  }
  return {
    subjectCn: cnAfter("subject"),
    issuerCn: cnAfter("issuer"),
    notAfter: new Date(notAfterStr),
    sha256,
    sans,
  };
}

/** True if `crtPath` chains to `caCrtPath` (openssl verify, with the given purpose). */
export function verifies(
  ossl: Openssl,
  caCrtPath: string,
  crtPath: string,
  purpose: "sslserver" | "sslclient",
): boolean {
  try {
    const out = ossl.run(["verify", "-CAfile", caCrtPath, "-purpose", purpose, crtPath]);
    return /: OK\s*$/.test(out.trim());
  } catch {
    return false;
  }
}

/**
 * True if the private key at `keyPath` belongs to `crtPath`. openssl derives the public
 * key from the private key internally and prints only the public half, so key material
 * never passes through this process.
 */
export function keyMatchesCert(ossl: Openssl, keyPath: string, crtPath: string): boolean {
  try {
    const fromKey = ossl.run(["pkey", "-in", keyPath, "-pubout"]);
    const fromCrt = ossl.run(["x509", "-in", crtPath, "-noout", "-pubkey"]);
    return fromKey.trim() === fromCrt.trim();
  } catch {
    return false;
  }
}

/** Random positive 128-bit serial (RFC 5280: unique, ≤ 20 octets, positive). */
function randomSerial(): string {
  const b = randomBytes(16);
  b[0] = (b[0] ?? 0) & 0x7f; // keep it positive
  return `0x${b.toString("hex")}`;
}

/** Best-effort owner-only permissions (POSIX); on Windows the secrets/ dir ACL applies. */
function restrict(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    /* not supported on this filesystem */
  }
}

/** Generates a P-256 private key at `keyPath` (openssl writes it directly). */
function genKey(ossl: Openssl, keyPath: string): void {
  mkdirSync(dirname(keyPath), { recursive: true });
  ossl.run(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", keyPath]);
  restrict(keyPath);
}

/** Runs `fn` with a private temp dir for openssl config/CSR files, then removes it. */
function withTemp<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "autobrew-devca-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A CA on disk. */
export interface CaPaths {
  key: string;
  crt: string;
}

/** Options for {@link ensureCa}. */
export interface CaSpec extends CaPaths {
  cn: string;
  /** openssl `nameConstraints` value, e.g. `critical, permitted;DNS:localhost`. */
  nameConstraints?: string;
  rotate?: boolean;
}

/** Result of an ensure* call. */
export interface EnsureResult {
  path: string;
  action: "created" | "kept" | "reissued";
  info: CertInfo;
}

/**
 * Creates a self-signed root CA if missing (or when `rotate`). `pathlen:0`: it can only
 * sign leaves, never intermediates. An existing CA is never silently replaced, because
 * that would invalidate every cert already flashed to hardware.
 */
export function ensureCa(ossl: Openssl, spec: CaSpec): EnsureResult {
  assertCommonName(spec.cn);
  const exists =
    existsSync(spec.key) && existsSync(spec.crt) && keyMatchesCert(ossl, spec.key, spec.crt);
  if (exists && spec.rotate !== true)
    return { path: spec.crt, action: "kept", info: inspectCert(ossl, spec.crt) };
  genKey(ossl, spec.key);
  withTemp((tmp) => {
    const cnf = join(tmp, "ca.cnf");
    writeFileSync(
      cnf,
      [
        "[req]",
        "prompt = no",
        "distinguished_name = dn",
        "[dn]",
        "O = AutoBrew Local Dev",
        `CN = ${spec.cn}`,
        "[v3_ca]",
        "basicConstraints = critical, CA:TRUE, pathlen:0",
        "keyUsage = critical, keyCertSign, cRLSign",
        "subjectKeyIdentifier = hash",
        ...(spec.nameConstraints === undefined
          ? []
          : [`nameConstraints = ${spec.nameConstraints}`]),
        "",
      ].join("\n"),
    );
    ossl.run([
      "req",
      "-new",
      "-x509",
      "-config",
      cnf,
      "-extensions",
      "v3_ca",
      "-key",
      spec.key,
      "-sha256",
      "-days",
      String(CA_DAYS),
      "-set_serial",
      randomSerial(),
      "-out",
      spec.crt,
    ]);
  });
  return {
    path: spec.crt,
    action: exists ? "reissued" : "created",
    info: inspectCert(ossl, spec.crt),
  };
}

/** Options for {@link ensureLeaf}. */
export interface LeafSpec {
  ca: CaPaths;
  key: string;
  crt: string;
  cn: string;
  sans: San[];
  usage: "server" | "client";
  force?: boolean;
  /** Copy the issuing CA cert next to the leaf as this file (bundle for devices/services). */
  caCopy?: string;
}

/**
 * Issues (or keeps) a leaf cert signed by `ca`. Re-issues when the cert is missing, no
 * longer chains to the CA (CA rotated), its key doesn't match, the CN/SANs changed (e.g.
 * the LAN IP moved), or it expires within {@link RENEW_BEFORE_DAYS}. The existing private
 * key is reused on re-issue so a flashed device keeps working after a SAN-only change.
 */
export function ensureLeaf(ossl: Openssl, spec: LeafSpec): EnsureResult {
  assertCommonName(spec.cn);
  spec.sans.forEach(assertSan);
  const purpose = spec.usage === "server" ? "sslserver" : "sslclient";
  const haveCrt = existsSync(spec.crt) && existsSync(spec.key);
  let reason: string | null = haveCrt ? null : "missing";
  if (haveCrt) {
    const info = inspectCert(ossl, spec.crt);
    const renewBy = Date.now() + RENEW_BEFORE_DAYS * 86_400_000;
    if (spec.force === true) reason = "forced";
    else if (!verifies(ossl, spec.ca.crt, spec.crt, purpose))
      reason = "does not chain to current CA";
    else if (!keyMatchesCert(ossl, spec.key, spec.crt)) reason = "key mismatch";
    else if (info.subjectCn !== spec.cn) reason = "CN changed";
    else if (sanKey(info.sans) !== sanKey(spec.sans)) reason = "SANs changed";
    else if (info.notAfter.getTime() < renewBy) reason = "expiring";
    if (reason === null) {
      if (spec.caCopy !== undefined) copyFileSync(spec.ca.crt, spec.caCopy);
      return { path: spec.crt, action: "kept", info };
    }
  }
  if (!existsSync(spec.key)) genKey(ossl, spec.key);
  withTemp((tmp) => {
    const cnf = join(tmp, "leaf.cnf");
    const csr = join(tmp, "leaf.csr");
    writeFileSync(
      cnf,
      [
        "[req]",
        "prompt = no",
        "distinguished_name = dn",
        "[dn]",
        "O = AutoBrew Local Dev",
        `CN = ${spec.cn}`,
        "[v3_leaf]",
        "basicConstraints = critical, CA:FALSE",
        "keyUsage = critical, digitalSignature",
        `extendedKeyUsage = ${spec.usage === "server" ? "serverAuth" : "clientAuth"}`,
        "subjectKeyIdentifier = hash",
        "authorityKeyIdentifier = keyid, issuer",
        ...(spec.sans.length > 0 ? [`subjectAltName = ${sanConfig(spec.sans)}`] : []),
        "",
      ].join("\n"),
    );
    ossl.run(["req", "-new", "-config", cnf, "-key", spec.key, "-out", csr]);
    ossl.run([
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      spec.ca.crt,
      "-CAkey",
      spec.ca.key,
      "-set_serial",
      randomSerial(),
      "-days",
      String(LEAF_DAYS),
      "-sha256",
      "-extfile",
      cnf,
      "-extensions",
      "v3_leaf",
      "-out",
      spec.crt,
    ]);
  });
  if (!verifies(ossl, spec.ca.crt, spec.crt, purpose))
    throw new Error(`issued cert ${spec.crt} failed verification`);
  if (spec.caCopy !== undefined) copyFileSync(spec.ca.crt, spec.caCopy);
  return {
    path: spec.crt,
    action: haveCrt ? "reissued" : "created",
    info: inspectCert(ossl, spec.crt),
  };
}

/** Reads a small public JSON file if present (manifest); returns undefined otherwise. */
export function readJsonIfExists(path: string): unknown {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}
