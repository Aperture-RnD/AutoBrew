// SPDX-License-Identifier: UNLICENSED
/**
 * RFC 9562 UUID version 7: 48-bit Unix ms timestamp + 74 random bits. Command IDs use it
 * so `CMD#<cmdId>` sort keys are time-ordered (newest-first listing is one Query) while
 * staying unguessable. Randomness comes from the CSPRNG.
 */
import { randomBytes } from "node:crypto";

/** Returns a lower-case UUIDv7 for time `nowMs` (matches shared `CMD_ID_PATTERN`). */
export function uuidv7(nowMs: number = Date.now()): string {
  const b = randomBytes(16);
  const ts = BigInt(Math.floor(nowMs));
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x70; // version 7
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80; // variant 10xx
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
