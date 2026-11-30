// SPDX-License-Identifier: UNLICENSED
/**
 * Test helpers. ALL fake secrets are generated at runtime from random bytes,
 * and literal prefixes are split so this source file itself never matches a
 * rule (CLAUDE.md 1.1: no realistic secret literals in the repo).
 */
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

export const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export const LOWER = "abcdefghijklmnopqrstuvwxyz";
export const DIGITS = "0123456789";
export const ALNUM = UPPER + LOWER + DIGITS;
export const HEX = "0123456789abcdef";

/** Random string of `n` characters drawn from `alphabet`. */
export function rand(alphabet: string, n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += alphabet.charAt(randomInt(alphabet.length));
  return s;
}

/**
 * Random token with n DISTINCT characters (letters and digits guaranteed), so
 * its Shannon entropy is exactly log2(n): deterministic for entropy tests.
 */
export function distinctToken(n: number): string {
  const pool = ALNUM.split(""); // ASCII-only alphabet, so code units are characters
  for (let i = pool.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [pool[i], pool[j]] = [pool[j] as string, pool[i] as string];
  }
  const picked = pool.slice(0, n);
  // Guarantee at least one digit and one letter.
  if (!picked.some((c) => DIGITS.includes(c))) picked[0] = DIGITS[randomInt(10)] ?? "7";
  if (!picked.some((c) => !DIGITS.includes(c))) picked[1] = "Q";
  return picked.join("");
}

/** 12-digit account ID that is never one of AWS's documented examples. */
export function fakeAccountId(): string {
  return `9${rand(DIGITS, 10)}7`;
}

const DASH5 = "-".repeat(5);
/** PEM armor line, built so the literal never appears in source. */
export function pemLine(kind: "BEGIN" | "END", label: string): string {
  return `${DASH5}${kind} ${label}${DASH5}`;
}
/** Label "RSA PRIVATE KEY" assembled at runtime. */
export const PRIV_LABEL = ["RSA", "PRIV" + "ATE", "KEY"].join(" ");

/** A runtime-generated fake for one rule: full text plus the secret part. */
export interface Fake {
  readonly text: string;
  readonly secret: string;
}

/** Generators for every content rule id (secret-bearing value + context). */
export const FAKES: Record<string, () => Fake> = {
  "pem-block": () => {
    const body = rand(ALNUM, 64);
    const secret = `${pemLine("BEGIN", PRIV_LABEL)}\n${body}\n${pemLine("END", PRIV_LABEL)}`;
    return { text: `key:\n${secret}\n`, secret };
  },
  "pem-private-key-header": () => {
    const secret = pemLine("BEGIN", PRIV_LABEL);
    return { text: `${secret}\n${rand(ALNUM, 64)}\n(truncated)`, secret };
  },
  "aws-access-key-id": () => {
    const secret = "AK" + "IA" + rand(UPPER + DIGITS, 16);
    return { text: `aws key ${secret} here`, secret };
  },
  "aws-secret-access-key": () => {
    const secret = rand(ALNUM + "/+", 40);
    return { text: `aws_secret_access_key = ${secret}`, secret };
  },
  "aws-account-id-arn": () => {
    const secret = fakeAccountId();
    return { text: `role: arn:aws:iam::${secret}:role/Deploy`, secret };
  },
  "aws-account-id-assignment": () => {
    const secret = fakeAccountId();
    return { text: `AWS_ACCOUNT` + `_ID=${secret}`, secret };
  },
  "aws-iot-endpoint": () => {
    const secret = `${rand(LOWER + DIGITS, 14)}-ats.iot.us-west-2.amazon` + "aws.com";
    return { text: `endpoint: ${secret}`, secret };
  },
  jwt: () => {
    const seg = (n: number): string => rand(ALNUM + "-_", n);
    const secret = `ey` + `J${seg(20)}.ey` + `J${seg(30)}.${seg(43)}`;
    return { text: `Authorization: Bearer ${secret}`, secret };
  },
  "llm-api-key": () => {
    const secret = "sk" + "-" + rand(ALNUM, 40);
    return { text: `const k = "${secret}";`, secret };
  },
  "glm-api-key": () => {
    const secret = `${rand(HEX, 32)}.${rand(ALNUM, 16)}`;
    return { text: `glm ${secret}`, secret };
  },
  "github-token": () => {
    const secret = "gh" + "p_" + rand(ALNUM, 36);
    return { text: `token ${secret}`, secret };
  },
  "npm-token": () => {
    const secret = "np" + "m_" + rand(ALNUM, 36);
    return { text: `//registry.npmjs.org/:_authToken=${secret}`, secret };
  },
  "google-api-key": () => {
    const secret = "AI" + "za" + rand(ALNUM + "_-", 35);
    return { text: `maps ${secret}`, secret };
  },
  "slack-token": () => {
    const secret = "xo" + "xb-" + rand(DIGITS, 12) + "-" + rand(ALNUM, 24);
    return { text: `slack ${secret}`, secret };
  },
  "stripe-key": () => {
    const secret = "sk" + "_live_" + rand(ALNUM, 24);
    return { text: `stripe ${secret}`, secret };
  },
  "url-credentials": () => {
    const secret = rand(ALNUM, 14);
    return { text: `MQTT_URL=mqtts://gateway:${secret}@broker.example.test:8883`, secret };
  },
  "kconfig-secret-default": () => {
    const secret = rand(ALNUM, 14);
    return {
      text: `config APP_WIFI_PASSWORD\n\tstring "Wi-Fi password"\n\tdefault "${secret}"\n`,
      secret,
    };
  },
  "credential-assignment": () => {
    const secret = rand(ALNUM, 18);
    return { text: `db_pass` + `word: "${secret}"`, secret };
  },
  "vite-secret-env-name": () => {
    const secret = "VI" + "TE_LLM_API" + "_KEY";
    return { text: `${secret}=whatever`, secret };
  },
};

/** Run git in `cwd`, throwing on failure. */
export function gitIn(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** Create a temporary git repo with a local identity; returns its path and a cleanup fn. */
export function tempRepo(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "autobrew-scan-"));
  gitIn(dir, ["init", "-q", "-b", "main"]);
  gitIn(dir, ["config", "user.email", "test@example.test"]);
  gitIn(dir, ["config", "user.name", "Scanner Test"]);
  gitIn(dir, ["config", "commit.gpgsign", "false"]);
  gitIn(dir, ["config", "core.hooksPath", "/dev/null"]); // never run any hooks in fixtures
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Minimal ZIP writer (stored or deflate) for zip-reader tests. */
export function makeZip(entries: { name: string; data: Buffer; deflate?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const comp = e.deflate ? deflateRawSync(e.data) : e.data;
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(e.deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(e.deflate ? 8 : 0, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    centrals.push(cen, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
