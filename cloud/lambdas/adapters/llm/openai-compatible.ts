// SPDX-License-Identifier: UNLICENSED
/**
 * OpenAI-compatible Chat Completions adapter (ADR-0005): `POST {baseUrl}/chat/completions`
 * with plain `fetch`, so any provider or self-hosted server that speaks this API (vLLM,
 * llama.cpp, hosted open-weight models such as GLM) works by configuration alone: base
 * URL + model ID (non-secret) and an API key from Secrets Manager.
 *
 * Safety properties:
 *  - HTTPS only (TLS verification is Node's default and is never disabled). Plain HTTP is
 *    accepted ONLY for a loopback host when the caller opts in (tests, a local model
 *    server); the Lambda wiring never opts in.
 *  - NO `tools`, `functions` or `tool_choice` in the request: the model can only return text.
 *  - Per-attempt timeout, an overall deadline, and at most ONE retry (network errors,
 *    timeouts, 429 and 5xx only) with jitter.
 *  - Redirects are refused (the key must never be sent to another origin).
 *  - Response size capped; body validated before use.
 *  - Logs carry request ID, attempt, status, latency and token counts. Never the key, the
 *    prompt or the response text.
 */
import { z } from "zod";
import {
  LlmError,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
  type Logger,
} from "../../core/ports.ts";
import type { ApiKeySource } from "./key-cache.ts";

/** Largest provider response the adapter reads (a 600-token answer is a few KiB). */
export const MAX_LLM_RESPONSE_BYTES = 256 * 1024;
/** Default per-attempt timeout. */
export const ATTEMPT_TIMEOUT_MS = 12_000;
/** Total attempts (the first try plus one retry). */
export const MAX_ATTEMPTS = 2;
/** A retry is only started when at least this much of the deadline is left. */
const MIN_RETRY_BUDGET_MS = 3_000;

/** Allowed model identifiers (provider IDs like `glm-4.5-air`, `org/model:tag`). */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/**
 * Reasoning effort values the adapter will send. Reasoning models (OpenAI's GPT-5 and
 * later) accept a model-dependent subset; the lowest one a model supports uses the fewest
 * hidden "thinking" tokens, which is what a short, data-grounded answer needs.
 */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** True when `v` is one of the allowed reasoning effort values. */
export function isReasoningEffort(v: string): v is ReasoningEffort {
  return (REASONING_EFFORTS as readonly string[]).includes(v);
}

/** Configuration of the adapter. */
export interface OpenAiCompatibleOptions {
  baseUrl: string;
  model: string;
  /**
   * Set for a reasoning model. The request then uses the reasoning-model fields
   * (`max_completion_tokens`, `reasoning_effort`) and leaves out `temperature`, which
   * those models reject. Unset keeps the classic Chat Completions fields that most
   * OpenAI-compatible servers expect.
   */
  reasoningEffort?: ReasoningEffort;
  key: ApiKeySource;
  log: Logger;
  /** Opt-in for `http://127.0.0.1` / `localhost` (tests, local model servers). */
  allowLoopbackHttp?: boolean;
  attemptTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Delay before the retry (injectable for tests). */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Validates the non-secret config and returns the completions URL. Throws a plain Error
 * (config is fixed at deploy time, so this fails the cold start loudly).
 */
export function completionsUrl(baseUrl: string, model: string, allowLoopbackHttp = false): URL {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error("LLM base URL is not a valid URL");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback && allowLoopbackHttp)) {
    throw new Error("LLM base URL must use https");
  }
  if (u.username !== "" || u.password !== "")
    throw new Error("LLM base URL must not contain credentials");
  if (u.search !== "" || u.hash !== "")
    throw new Error("LLM base URL must not have a query or fragment");
  if (!MODEL_ID_RE.test(model)) throw new Error("LLM model ID has an invalid format");
  return new URL(`${u.href.replace(/\/+$/, "")}/chat/completions`);
}

/** The parts of a Chat Completions response we use (other fields are ignored). */
const CompletionResponse = z.object({
  model: z.string().max(256).optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable().optional() }),
        finish_reason: z.string().max(64).nullable().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative(),
      completion_tokens: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
});

/** Reads a response body as UTF-8, failing past `max` bytes (no unbounded buffering). */
async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > max) throw new LlmError("invalid_response", res.status);
  if (res.body === null) return "";
  // fetch bodies are byte streams; the DOM-less Node typings leave the chunk type open.
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new LlmError("invalid_response", res.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Maps a provider HTTP status to a failure and whether retrying could help. */
function classify(status: number): { reason: LlmError["reason"]; retry: boolean } {
  if (status === 401 || status === 403) return { reason: "auth", retry: false };
  if (status === 429) return { reason: "rate_limited", retry: true };
  if (status >= 500) return { reason: "http_error", retry: true };
  return { reason: "http_error", retry: false };
}

/** The real provider adapter. */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly model: string;
  private readonly reasoningEffort: ReasoningEffort | undefined;
  private readonly url: URL;
  private readonly key: ApiKeySource;
  private readonly log: Logger;
  private readonly attemptTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  /** Validates the config (throws on a bad base URL or model ID). */
  constructor(o: OpenAiCompatibleOptions) {
    this.url = completionsUrl(o.baseUrl, o.model, o.allowLoopbackHttp ?? false);
    this.model = o.model;
    this.reasoningEffort = o.reasoningEffort;
    this.key = o.key;
    this.log = o.log;
    this.attemptTimeoutMs = o.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS;
    this.fetchImpl = o.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = o.now ?? Date.now;
    this.sleep =
      o.sleep ??
      ((ms) =>
        new Promise((r) => {
          setTimeout(r, ms);
        }));
  }

  /** One completion with a deadline and at most one retry. */
  async complete(req: LlmRequest): Promise<LlmResult> {
    const deadline = this.now() + req.deadlineMs;
    // Request body: model, messages and limits only. Deliberately no tools/functions.
    // Reasoning models count their hidden reasoning against max_completion_tokens and
    // reject a custom temperature, so they get a different set of limit fields.
    const limits =
      this.reasoningEffort === undefined
        ? { max_tokens: req.maxTokens, temperature: req.temperature }
        : { max_completion_tokens: req.maxTokens, reasoning_effort: this.reasoningEffort };
    const body = JSON.stringify({
      model: this.model,
      messages: req.messages,
      ...limits,
      stream: false,
    });
    let last: LlmError = new LlmError("timeout");
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const remaining = deadline - this.now();
      if (remaining <= 0 || (attempt > 1 && remaining < MIN_RETRY_BUDGET_MS)) break;
      const started = this.now();
      try {
        const result = await this.attempt(body, Math.min(this.attemptTimeoutMs, remaining));
        this.log.info("llm completion", {
          requestId: req.requestId,
          attempt,
          ms: this.now() - started,
          promptTokens: result.usage?.promptTokens ?? null,
          completionTokens: result.usage?.completionTokens ?? null,
        });
        return { ...result, attempts: attempt };
      } catch (err) {
        last = err instanceof LlmError ? err : new LlmError("network");
        const retry = (err as { retry?: boolean }).retry === true;
        this.log.warn("llm attempt failed", {
          requestId: req.requestId,
          attempt,
          reason: last.reason,
          status: last.status,
          ms: this.now() - started,
        });
        if (!retry) throw last;
        if (attempt < MAX_ATTEMPTS) await this.sleep(200 + Math.floor(Math.random() * 400));
      }
    }
    throw last;
  }

  /** One HTTP attempt. Throws LlmError, tagged with `retry` when another try could help. */
  private async attempt(body: string, timeoutMs: number): Promise<Omit<LlmResult, "attempts">> {
    const key = await this.key.get();
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut =
        (err as Error).name === "TimeoutError" || (err as Error).name === "AbortError";
      throw retryable(new LlmError(timedOut ? "timeout" : "network"));
    }
    if (!res.ok) {
      // Drain without reading into logs (provider error bodies can echo the prompt).
      await res.body?.cancel().catch(() => undefined);
      const c = classify(res.status);
      if (c.reason === "auth") this.key.invalidate(); // re-fetch a rotated key next time
      const e = new LlmError(c.reason, res.status);
      throw c.retry ? retryable(e) : e;
    }
    let parsed;
    try {
      parsed = CompletionResponse.safeParse(
        JSON.parse(await readCapped(res, MAX_LLM_RESPONSE_BYTES)),
      );
    } catch (err) {
      if (err instanceof LlmError) throw err;
      throw new LlmError("invalid_response", res.status);
    }
    const choice = parsed.success ? parsed.data.choices[0] : undefined;
    const text = choice?.message.content ?? "";
    if (!parsed.success || text.trim().length === 0)
      throw new LlmError("invalid_response", res.status);
    const u = parsed.data.usage;
    return {
      text,
      model: parsed.data.model ?? this.model,
      usage: u ? { promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens } : null,
    };
  }
}

/** Marks an error as worth one retry. */
function retryable(e: LlmError): LlmError {
  return Object.assign(e, { retry: true });
}
