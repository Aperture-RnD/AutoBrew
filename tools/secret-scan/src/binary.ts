// SPDX-License-Identifier: UNLICENSED
/**
 * Turning arbitrary file bytes into scannable text.
 *
 * Firmware images (.bin/.elf, Intel .hex) can carry baked-in Wi-Fi passwords,
 * IoT endpoints, or private keys. We extract printable ASCII runs (like the
 * Unix `strings` tool) and scan those, reporting byte offsets.
 */

/** A printable-string run and its byte offset in the (decoded) image. */
export interface StringRun {
  readonly offset: number;
  readonly text: string;
}

/** Heuristic: a NUL byte in the first 8 KiB means binary (same rule as git). */
export function isBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * Extract runs of printable ASCII (0x20-0x7e and tab) of at least `minLen`
 * bytes. Newlines end a run so each run maps to one scan "line".
 */
export function extractStrings(buf: Uint8Array, minLen = 6): StringRun[] {
  const runs: StringRun[] = [];
  let start = -1;
  const flush = (end: number): void => {
    if (start >= 0 && end - start >= minLen) {
      runs.push({ offset: start, text: Buffer.from(buf.subarray(start, end)).toString("latin1") });
    }
    start = -1;
  };
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i] ?? 0;
    const printable = (b >= 0x20 && b <= 0x7e) || b === 0x09;
    if (printable) {
      if (start < 0) start = i;
    } else {
      flush(i);
    }
  }
  flush(buf.length);
  return runs;
}

/**
 * Decode an Intel HEX file into its data bytes, concatenated in record order.
 * Why concatenate rather than place by address: we only need contiguous
 * strings, and firmware data records are emitted sequentially. Malformed
 * lines are skipped (the scan must not crash on odd input).
 */
export function decodeIntelHex(text: string): Uint8Array {
  const chunks: Buffer[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(":") || line.length < 11) continue;
    const len = Number.parseInt(line.slice(1, 3), 16);
    const type = Number.parseInt(line.slice(7, 9), 16);
    if (Number.isNaN(len) || type !== 0) continue; // only data records carry payload
    const data = line.slice(9, 9 + len * 2);
    if (data.length !== len * 2 || !/^[0-9a-fA-F]*$/.test(data)) continue;
    chunks.push(Buffer.from(data, "hex"));
  }
  return Buffer.concat(chunks);
}

/** True if the text looks like an Intel HEX image. */
export function looksLikeIntelHex(path: string, text: string): boolean {
  return /\.(?:hex|ihex)$/i.test(path) && /^:[0-9A-Fa-f]{10,}/.test(text.trimStart());
}

/** Scannable view of a file: either plain text, or string runs from binary data. */
export type Scannable = { kind: "text"; text: string } | { kind: "binary"; runs: StringRun[] };

/** Convert file bytes to a {@link Scannable}, decoding Intel HEX and binaries. */
export function toScannable(path: string, buf: Uint8Array): Scannable {
  if (isBinary(buf)) return { kind: "binary", runs: extractStrings(buf) };
  const text = Buffer.from(buf).toString("utf8");
  if (looksLikeIntelHex(path, text))
    return { kind: "binary", runs: extractStrings(decodeIntelHex(text)) };
  return { kind: "text", text };
}
