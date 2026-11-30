/**
 * Seeded, deterministic pseudo-random numbers (mulberry32). The simulator never calls
 * Math.random() or reads the wall clock while generating a scenario, so the same seed
 * always yields the byte-identical event stream.
 *
 * NOT cryptographically secure — it only drives simulated data. The few "secret-like"
 * values the simulator needs (claim codes, BLE passkeys) are fake, generated at runtime
 * from this PRNG, and never committed anywhere.
 */

/** A deterministic random source. */
export interface Rng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max] (inclusive). */
  int(min: number, max: number): number;
  /** Uniform float in [min, max). */
  range(min: number, max: number): number;
  /** Standard normal sample (Box-Muller). */
  normal(): number;
  /** Uniformly chosen element. Throws on an empty array. */
  pick<T>(items: readonly T[]): T;
  /**
   * An independent child stream derived from this stream's seed and `label`. Forking by
   * label (instead of drawing from a shared stream) keeps components independent: adding
   * a node to a scenario does not change the numbers another node sees.
   */
  fork(label: string): Rng;
}

/** 32-bit FNV-1a hash of a string (stable seed derivation for {@link Rng.fork}). */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Creates a mulberry32 generator from a 32-bit seed. */
export function createRng(seed: number): Rng {
  const base = seed >>> 0;
  let state = base;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const rng: Rng = {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    range: (min, max) => min + next() * (max - min),
    normal: () => {
      // Box-Muller; 1 - next() avoids log(0).
      const u = 1 - next();
      const v = next();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
    pick: (items) => {
      if (items.length === 0) throw new RangeError('pick from empty array');
      return items[Math.floor(next() * items.length)] as (typeof items)[number];
    },
    fork: (label) => createRng((base ^ fnv1a(label)) >>> 0),
  };
  return rng;
}

/** Lower-case RFC 9562 UUID v4 from the PRNG (matches `CorrelationId` in shared). */
export function uuidV4(rng: Rng): string {
  const b = Array.from({ length: 16 }, () => rng.int(0, 255));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40; // version 4
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80; // RFC 9562 variant
  const h = b.map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Crockford base32 alphabet used by claim codes (no I, L, O, U). */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A fake claim code `XXXX-XXXX-XXXX-XXXX` (valid `ClaimCode` format) for a simulated node. */
export function fakeClaimCode(rng: Rng): string {
  const groups = Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => CROCKFORD[rng.int(0, 31)] ?? '0').join(''),
  );
  return groups.join('-');
}

/** A fake 6-digit BLE passkey for a simulated node (valid `BlePasskey` format). */
export function fakePasskey(rng: Rng): string {
  return String(rng.int(0, 999_999)).padStart(6, '0');
}
