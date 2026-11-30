// SPDX-License-Identifier: UNLICENSED
/**
 * Opaque, server-signed history cursors (shared `HistoryPage.nextCursor`).
 *
 * cursor = base64url( MAC[16] || payload ), payload = JSON {n, s, f, t, r}:
 *   n nodeId · s last returned sort key · f/t the query's from/to · r the src filter.
 * The MAC (HMAC-SHA256, truncated to 128 bits, via {@link CursorSigner}) stops clients
 * from forging continuation keys, and binding the cursor to node + range + filter means a
 * cursor from one query (or one user's node) is useless for any other query. Even a
 * forged key could only move within the caller's own, already ownership-checked node.
 */
import { timingSafeEqual } from "node:crypto";
import type { CursorSigner } from "./ports.ts";

const MAC_BYTES = 16;

/** What a cursor is bound to. */
export interface CursorBinding {
  nodeId: string;
  from: string;
  to: string;
  src: string;
}

/** Creates a cursor that continues after sort key `lastSk`. */
export async function encodeCursor(
  signer: CursorSigner,
  b: CursorBinding,
  lastSk: string,
): Promise<string> {
  const payload = Buffer.from(
    JSON.stringify({ n: b.nodeId, s: lastSk, f: b.from, t: b.to, r: b.src }),
    "utf8",
  );
  const mac = (await signer.sign(payload)).subarray(0, MAC_BYTES);
  return Buffer.concat([mac, payload]).toString("base64url");
}

/**
 * Returns the sort key to continue after, or null if the cursor is malformed, forged, or
 * was issued for a different node/range/filter (the caller answers 400).
 */
export async function decodeCursor(
  signer: CursorSigner,
  b: CursorBinding,
  cursor: string,
): Promise<string | null> {
  const raw = Buffer.from(cursor, "base64url");
  if (raw.length <= MAC_BYTES || raw.length > 400) return null;
  const mac = raw.subarray(0, MAC_BYTES);
  const payload = raw.subarray(MAC_BYTES);
  const expected = (await signer.sign(payload)).subarray(0, MAC_BYTES);
  if (expected.length !== MAC_BYTES || !timingSafeEqual(mac, expected)) return null;
  let p: unknown;
  try {
    p = JSON.parse(payload.toString("utf8"));
  } catch {
    return null;
  }
  const c = p as { n?: unknown; s?: unknown; f?: unknown; t?: unknown; r?: unknown };
  if (c.n !== b.nodeId || c.f !== b.from || c.t !== b.to || c.r !== b.src) return null;
  return typeof c.s === "string" && c.s.startsWith("TS#") ? c.s : null;
}
