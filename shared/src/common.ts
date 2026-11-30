/**
 * Common primitives shared by every AutoBrew contract.
 *
 * Design rules applied everywhere in this package:
 *  - Every object schema is `.strict()` (z.strictObject): unknown fields are rejected at
 *    every trust boundary (CLAUDE.md §6, OWASP API3 "mass assignment").
 *  - Every string, array and number is bounded so a hostile peer cannot make a parser
 *    allocate unbounded memory or store absurd values.
 *  - Device/MQTT messages carry `v: 1`; a breaking change bumps `v` *and* the topic
 *    version segment (`autobrew/v2/...`), so old and new firmware can coexist.
 */
import { z } from 'zod';

/** Wire-format version carried in every device/MQTT message (`"v": 1`). */
export const WIRE_VERSION = 1 as const;

/** Literal schema for the wire version field. */
export const WireVersion = z.literal(WIRE_VERSION);

/**
 * Lower bound for any device timestamp: 2024-01-01T00:00:00.000Z.
 * A reading stamped before this means the gateway clock was never synced (epoch 1970)
 * and must not be stored as history.
 */
export const MIN_EPOCH_MS = 1_704_067_200_000;

/**
 * Upper bound for any timestamp: 2100-01-01T00:00:00.000Z. Keeps ISO-8601 renderings
 * fixed-width (4-digit year) so `TS#<iso>` sort keys sort lexicographically = chronologically.
 */
export const MAX_EPOCH_MS = 4_102_444_800_000;

/** Largest value of an unsigned 32-bit counter (sequence numbers on the BLE link). */
export const U32_MAX = 4_294_967_295;

/**
 * Epoch milliseconds (UTC) as used on the MQTT wire. Integers are cheaper than ISO
 * strings for firmware to produce; the cloud converts to ISO-8601 for keys and the API.
 */
export const EpochMs = z.int().min(MIN_EPOCH_MS).max(MAX_EPOCH_MS);

/** ISO-8601 UTC timestamp with millisecond precision, e.g. `2026-10-20T14:03:07.250Z`. */
export const IsoTimestamp = z.iso.datetime({ offset: false, precision: 3 });

/** Unsigned 32-bit counter. */
export const U32 = z.int().min(0).max(U32_MAX);

/** Converts epoch milliseconds to the canonical fixed-width ISO-8601 string. */
export function epochMsToIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Converts a canonical ISO-8601 string to epoch milliseconds. */
export function isoToEpochMs(iso: string): number {
  return Date.parse(iso);
}

/**
 * A bounded, single-line human label (device names, channel labels).
 * Control characters are rejected so labels can't smuggle line breaks into logs or
 * LLM prompts (the assistant still fences device data as untrusted).
 */
export function label(max: number): z.ZodString {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u, 'must not contain control or format characters')
    .regex(/^\S(?:.*\S)?$/u, 'must not start or end with whitespace');
}
