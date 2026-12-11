// SPDX-License-Identifier: UNLICENSED
/**
 * Claim codes (docs/architecture.md §3): 16 Crockford base32 symbols = 80 random bits,
 * given to the owner when the node is provisioned. The cloud stores only an scrypt verifier in
 * `NODE#id/META.claimCodeHash`, format:
 *
 *   scrypt$N=16384,r=8,p=1$<salt base64>$<32-byte key base64>
 *
 * The claim endpoint must verify with exactly these parameters;
 * move this module to the cloud core (or shared/) so seed and API share it.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { normalizeClaimCode } from "@autobrew/shared";

/** Crockford base32 alphabet (no I, L, O, U). */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** scrypt cost parameters (≈16 MiB, tens of ms: fine for a rate-limited endpoint). */
export const SCRYPT_PARAMS = { N: 16_384, r: 8, p: 1 } as const;
const KEY_LEN = 32;
const SALT_LEN = 16;

/** Promise wrapper around crypto.scrypt with options. */
function scrypt(
  password: string,
  salt: Buffer,
  keylen: number,
  opts: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, opts, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** Generates a fresh claim code, e.g. `7KQ2-M9XD-4HPT-B0ZR`, from 80 CSPRNG bits. */
export function generateClaimCode(): string {
  const bytes = randomBytes(10); // 80 bits = 16 symbols × 5 bits
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let out = "";
  for (let i = 15; i >= 0; i--) out += CROCKFORD.charAt(Number((bits >> BigInt(i * 5)) & 31n));
  return (out.match(/.{4}/g) ?? []).join("-");
}

/** Hashes a (normalized) claim code into the stored verifier format. */
export async function hashClaimCode(code: string): Promise<string> {
  const norm = normalizeClaimCode(code);
  if (norm === null) throw new Error("invalid claim code");
  const salt = randomBytes(SALT_LEN);
  const key = await scrypt(norm, salt, KEY_LEN, { ...SCRYPT_PARAMS, maxmem: 64 * 1024 * 1024 });
  const { N, r, p } = SCRYPT_PARAMS;
  return `scrypt$N=${String(N)},r=${String(r)},p=${String(p)}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/**
 * Constant-time check of a user-supplied code against a stored verifier. Returns false
 * (never throws) for malformed input or verifiers, so callers can answer a uniform 404.
 */
export async function verifyClaimCode(code: string, verifier: string): Promise<boolean> {
  const norm = normalizeClaimCode(code);
  const m = /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(
    verifier,
  );
  if (norm === null || m === null) return false;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // Only accept the parameters we issue: a tampered verifier can't force a cheap hash
  // or a memory-exhausting one.
  if (N !== SCRYPT_PARAMS.N || r !== SCRYPT_PARAMS.r || p !== SCRYPT_PARAMS.p) return false;
  const expected = Buffer.from(m[5] ?? "", "base64");
  if (expected.length !== KEY_LEN) return false;
  const actual = await scrypt(norm, Buffer.from(m[4] ?? "", "base64"), KEY_LEN, {
    N,
    r,
    p,
    maxmem: 64 * 1024 * 1024,
  });
  return timingSafeEqual(actual, expected);
}
