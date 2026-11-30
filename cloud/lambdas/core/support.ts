// SPDX-License-Identifier: UNLICENSED
/** Small SDK-free building blocks shared by the Lambda and local wiring. */
import { createHmac } from "node:crypto";
import type { CursorSigner, Logger } from "./ports.ts";

/** HMAC-SHA256 cursor signer. The key comes from Secrets Manager (AWS) or is random per process (local). */
export class HmacCursorSigner implements CursorSigner {
  private readonly key: Buffer;

  /** @param key at least 32 bytes of secret key material (never logged) */
  constructor(key: Uint8Array) {
    if (key.byteLength < 32) throw new Error("cursor key must be >= 32 bytes");
    this.key = Buffer.from(key);
  }

  /** Returns the 32-byte MAC of `data`. */
  sign(data: Uint8Array): Promise<Uint8Array> {
    return Promise.resolve(createHmac("sha256", this.key).update(data).digest());
  }
}

/**
 * One-JSON-object-per-line logger (CloudWatch / local terminals). Callers pass only IDs,
 * types, statuses and error names — never tokens, bodies, passkeys or claim codes.
 */
export function jsonLogger(svc: string): Logger {
  const line = (level: string, msg: string, fields: Record<string, unknown> = {}): string =>
    JSON.stringify({ ts: new Date().toISOString(), level, svc, msg, ...fields });
  return {
    info: (m, f) => {
      console.log(line("info", m, f));
    },
    warn: (m, f) => {
      console.warn(line("warn", m, f));
    },
    error: (m, f) => {
      console.error(line("error", m, f));
    },
  };
}

/** A logger that drops everything (tests). */
export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Memoizes an async factory (lazy, once-per-container clients and secrets). */
export function lazy<T>(make: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => {
    p ??= make().catch((err: unknown) => {
      p = undefined; // retry on the next call instead of caching a failure
      throw err;
    });
    return p;
  };
}
