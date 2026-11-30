// SPDX-License-Identifier: UNLICENSED
/**
 * Application-level rate limits that API Gateway throttling / WAF cannot express because
 * they are keyed by user or node (ADR-0012): fixed windows stored as `RL#<bucket>#<id>` /
 * `W#<windowStart>` counters with a TTL. Coarser per-IP and per-account limits are
 * enforced in front of the API by the usage plan and WAF.
 */
import { HttpError } from "./http.ts";
import type { ApiDeps } from "./ports.ts";

/** One limit definition. */
export interface RateLimit {
  bucket: string;
  limit: number;
  windowMs: number;
  message: string;
}

/** Claim attempts per USER (shared route table: 5 / 15 min). Counted before the code check. */
export const CLAIM_LIMIT: RateLimit = {
  bucket: "claim",
  limit: 5,
  windowMs: 15 * 60_000,
  message: "Too many claim attempts. Try again later.",
};

/** startPairing commands per NODE (5 / 15 min). */
export const PAIRING_LIMIT: RateLimit = {
  bucket: "pair",
  limit: 5,
  windowMs: 15 * 60_000,
  message: "Too many pairing attempts for this node. Try again later.",
};

/**
 * Assistant questions per USER (20 / 15 min). Each question can cost LLM tokens, so this
 * and the daily cap below bound spend per account; API Gateway's per-method throttle and
 * the WAF per-IP rule bound bursts in front of it.
 */
export const ASSISTANT_LIMIT: RateLimit = {
  bucket: "asst",
  limit: 20,
  windowMs: 15 * 60_000,
  message: "Too many questions. Wait a few minutes and try again.",
};

/**
 * Assistant questions per USER per UTC day (100). With at most ~8k prompt tokens and 600
 * answer tokens per question, this caps one account at under 1M tokens a day.
 */
export const ASSISTANT_DAILY_LIMIT: RateLimit = {
  bucket: "asstday",
  limit: 100,
  windowMs: 86_400_000,
  message: "You have reached today's limit for assistant questions. Try again tomorrow.",
};

/** Consumes one unit or throws 429 with `Retry-After`. */
export async function enforceRateLimit(deps: ApiDeps, rl: RateLimit, id: string): Promise<void> {
  const r = await deps.store.consumeRateLimit(rl.bucket, id, rl.limit, rl.windowMs, deps.now());
  if (!r.allowed) {
    throw new HttpError("rate_limited", rl.message, {
      headers: { "retry-after": String(Math.max(1, r.retryAfterS)) },
    });
  }
}
