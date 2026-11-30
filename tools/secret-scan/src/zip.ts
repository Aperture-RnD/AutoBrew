// SPDX-License-Identifier: UNLICENSED
/**
 * Minimal, dependency-free ZIP reader (stored + deflate) for scanning the
 * submission archive. Zero deps keeps the scanner offline and auditable.
 *
 * Safety: the archive is untrusted input. We bound total and per-entry
 * inflated size (zip-bomb guard), reject ZIP64/encrypted/unknown methods
 * explicitly (fail closed: an entry we cannot read is an error, not "clean").
 */
import { inflateRawSync } from "node:zlib";

/** One archive member. */
export interface ZipEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly data: Buffer;
}

/** Limits for {@link readZip}. */
export interface ZipLimits {
  readonly maxEntryBytes: number;
  readonly maxTotalBytes: number;
  readonly maxEntries: number;
}

const DEFAULT_LIMITS: ZipLimits = {
  maxEntryBytes: 256 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxEntries: 100_000,
};

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

/** Error raised for archives the scanner refuses to treat as clean. */
export class ZipFormatError extends Error {
  override name = "ZipFormatError";
}

/** Locate the End Of Central Directory record (searching the trailing comment window). */
function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  throw new ZipFormatError("not a ZIP archive (no end-of-central-directory record)");
}

/** Parse and decompress every entry of a ZIP archive held in memory. */
export function readZip(buf: Buffer, limits: ZipLimits = DEFAULT_LIMITS): ZipEntry[] {
  const eocd = findEocd(buf);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new ZipFormatError("ZIP64 archives are not supported");
  }
  if (count > limits.maxEntries) throw new ZipFormatError(`too many entries (${count})`);
  if (cdOffset + cdSize > buf.length) throw new ZipFormatError("central directory out of bounds");

  const entries: ZipEntry[] = [];
  let total = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CEN)
      throw new ZipFormatError("corrupt central directory");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    // Bit 11 = UTF-8 names; otherwise CP437, for which latin1 is close enough for path checks.
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? "utf8" : "latin1");
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) throw new ZipFormatError(`encrypted entry cannot be scanned: ${name}`);
    if (size > limits.maxEntryBytes) throw new ZipFormatError(`entry too large: ${name}`);
    total += size;
    if (total > limits.maxTotalBytes)
      throw new ZipFormatError("archive expands beyond the size limit");

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== SIG_LOC) {
      throw new ZipFormatError(`corrupt local header: ${name}`);
    }
    const dataStart =
      localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (raw.length !== compSize) throw new ZipFormatError(`truncated entry: ${name}`);

    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
    else throw new ZipFormatError(`unsupported compression method ${method}: ${name}`);
    if (data.length !== size) throw new ZipFormatError(`size mismatch: ${name}`);

    entries.push({ name, isDirectory: name.endsWith("/"), data });
  }
  return entries;
}
