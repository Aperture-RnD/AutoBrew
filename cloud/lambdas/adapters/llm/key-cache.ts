// SPDX-License-Identifier: UNLICENSED
/**
 * In-memory cache for the LLM provider's API key (ADR-0005). The key is fetched from
 * Secrets Manager at runtime (never env vars, code or logs) and kept only in this
 * closure, for at most `ttlMs`, so a rotated key is picked up without a redeploy. A 401
 * from the provider calls {@link ApiKeySource.invalidate} so the next request re-fetches.
 */
import { LlmError } from "../../core/ports.ts";

/** Where the adapter gets its key. */
export interface ApiKeySource {
  /** Returns the current key; throws `LlmError("not_configured")` if there is none. */
  get(): Promise<string>;
  /** Drops the cached key (after the provider rejected it). */
  invalidate(): void;
}

/** Default cache lifetime: 5 minutes. */
export const KEY_TTL_MS = 5 * 60_000;

/**
 * Normalizes a stored secret value into an API key: either the raw key or a JSON object
 * `{"apiKey": "..."}`. Keys must be 8..4096 printable ASCII characters without spaces, so a
 * malformed secret can't inject HTTP headers. Returns null when unusable (never throws
 * with the value in the message).
 */
export function parseApiKeySecret(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  let v = raw.trim();
  if (v.startsWith("{")) {
    try {
      const o = JSON.parse(v) as unknown;
      const k =
        typeof o === "object" && o !== null ? (o as Record<string, unknown>)["apiKey"] : undefined;
      if (typeof k !== "string") return null;
      v = k.trim();
    } catch {
      return null;
    }
  }
  return /^[\x21-\x7e]{8,4096}$/.test(v) ? v : null;
}

/**
 * Wraps a key fetcher with a TTL cache. Concurrent callers share one in-flight fetch; a
 * failed fetch is not cached.
 */
export function cachedKeySource(
  fetchRaw: () => Promise<string | undefined>,
  opts: { ttlMs?: number; now?: () => number } = {},
): ApiKeySource {
  const ttl = opts.ttlMs ?? KEY_TTL_MS;
  const now = opts.now ?? Date.now;
  let cached: { key: string; at: number } | null = null;
  let inflight: Promise<string> | null = null;
  return {
    get(): Promise<string> {
      if (cached !== null && now() - cached.at < ttl) return Promise.resolve(cached.key);
      inflight ??= (async () => {
        try {
          const key = parseApiKeySecret(await fetchRaw());
          if (key === null) throw new LlmError("not_configured");
          cached = { key, at: now() };
          return key;
        } catch (err) {
          if (err instanceof LlmError) throw err;
          // The SDK error could name the secret ARN; report only the class.
          throw new LlmError("not_configured");
        } finally {
          inflight = null;
        }
      })();
      return inflight;
    },
    invalidate(): void {
      cached = null;
    },
  };
}
