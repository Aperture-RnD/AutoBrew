// SPDX-License-Identifier: UNLICENSED
/**
 * OpenAI-compatible adapter against a fake provider (a real HTTP server on 127.0.0.1,
 * loopback HTTP opted in for the test only): request shape (no tools, Bearer key,
 * limits), timeout and the single bounded retry, 401 → key re-fetch without retry,
 * redirects refused, oversized/invalid bodies rejected, and that logs never contain the
 * key, the prompt or the response text. Also the key cache and the config checks.
 * The API key is generated at runtime for each run.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  cachedKeySource,
  parseApiKeySecret,
  type ApiKeySource,
} from "../../lambdas/adapters/llm/key-cache.ts";
import {
  MAX_LLM_RESPONSE_BYTES,
  isReasoningEffort,
  OpenAiCompatibleProvider,
  completionsUrl,
} from "../../lambdas/adapters/llm/openai-compatible.ts";
import { LlmError, type LlmRequest } from "../../lambdas/core/ports.ts";
import { recordingLogger } from "../helpers/world.ts";

/** Runtime-generated fake key (never a literal in the repo). */
const KEY = `test-${randomBytes(18).toString("hex")}`;
const PROMPT_CANARY = `prompt-canary-${randomBytes(4).toString("hex")}`;
const ANSWER_CANARY = `answer-canary-${randomBytes(4).toString("hex")}`;

type Behaviour = (req: IncomingMessage, body: string, res: ServerResponse) => void;
let server: Server;
let baseUrl: string;
let behaviours: Behaviour[] = [];
let seen: { auth: string | undefined; body: Record<string, unknown>; path: string }[] = [];

/** A normal completion. */
const okReply: Behaviour = (_req, _body, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "cmpl-1",
      model: "fake-model-v1",
      choices: [
        { index: 0, message: { role: "assistant", content: ANSWER_CANARY }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    }),
  );
};
const status =
  (code: number, body = `{"error":{"message":"echo ${PROMPT_CANARY}"}}`): Behaviour =>
  (_req, _body, res) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(body);
  };
const hang: Behaviour = () => undefined; // never answers (timeout)

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      seen.push({
        auth: req.headers.authorization,
        body: JSON.parse(body || "{}") as Record<string, unknown>,
        path: req.url ?? "",
      });
      (behaviours.shift() ?? okReply)(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/v4`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  behaviours = [];
  seen = [];
});

/** A key source that counts fetches and invalidations. */
function countingKey(): ApiKeySource & { gets: number; invalidations: number } {
  const k = {
    gets: 0,
    invalidations: 0,
    get: () => {
      k.gets++;
      return Promise.resolve(KEY);
    },
    invalidate: () => {
      k.invalidations++;
    },
  };
  return k;
}

const req = (deadlineMs = 10_000): LlmRequest => ({
  messages: [
    { role: "system", content: "rules" },
    { role: "user", content: `data and question ${PROMPT_CANARY}` },
  ],
  maxTokens: 600,
  temperature: 0.1,
  deadlineMs,
  requestId: "req-1",
});

function provider(key: ApiKeySource = countingKey(), attemptTimeoutMs = 2_000) {
  const log = recordingLogger();
  const p = new OpenAiCompatibleProvider({
    baseUrl,
    model: "fake-model-v1",
    key,
    log,
    allowLoopbackHttp: true,
    attemptTimeoutMs,
    sleep: () => Promise.resolve(),
  });
  return { p, log };
}

/** Asserts that no log line contains the key, the prompt or the answer. */
function expectCleanLogs(lines: string[]): void {
  const all = lines.join("\n");
  expect(all).not.toContain(KEY);
  expect(all).not.toContain(PROMPT_CANARY);
  expect(all).not.toContain(ANSWER_CANARY);
}

describe("OpenAiCompatibleProvider", () => {
  it("posts model, messages and limits only (no tools) with the Bearer key", async () => {
    const { p, log } = provider();
    const r = await p.complete(req());
    expect(r).toMatchObject({
      text: ANSWER_CANARY,
      model: "fake-model-v1",
      usage: { promptTokens: 120, completionTokens: 30 },
      attempts: 1,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe("/api/v4/chat/completions");
    expect(seen[0]?.auth).toBe(`Bearer ${KEY}`);
    expect(Object.keys(seen[0]?.body ?? {}).sort()).toEqual(
      ["max_tokens", "messages", "model", "stream", "temperature"].sort(),
    );
    expect(seen[0]?.body).toMatchObject({ model: "fake-model-v1", max_tokens: 600, stream: false });
    expect(JSON.stringify(seen[0]?.body)).not.toMatch(/"tools"|"functions"|"tool_choice"/);
    expectCleanLogs(log.lines);
    expect(log.lines.join("\n")).toContain('"promptTokens":120');
  });

  it("for a reasoning model sends max_completion_tokens + reasoning_effort and no temperature", async () => {
    const p = new OpenAiCompatibleProvider({
      baseUrl,
      model: "fake-reasoning-v1",
      reasoningEffort: "none",
      key: countingKey(),
      log: recordingLogger(),
      allowLoopbackHttp: true,
      sleep: () => Promise.resolve(),
    });
    await p.complete(req());
    expect(Object.keys(seen[0]?.body ?? {}).sort()).toEqual(
      ["max_completion_tokens", "messages", "model", "reasoning_effort", "stream"].sort(),
    );
    expect(seen[0]?.body).toMatchObject({
      max_completion_tokens: 600,
      reasoning_effort: "none",
    });
  });

  it("allowlists reasoning effort values", () => {
    expect(isReasoningEffort("none")).toBe(true);
    expect(isReasoningEffort("minimal")).toBe(true);
    expect(isReasoningEffort("extreme")).toBe(false);
    expect(isReasoningEffort("")).toBe(false);
  });

  it("retries once after a timeout and succeeds", async () => {
    behaviours = [hang, okReply];
    const { p, log } = provider(countingKey(), 300);
    const r = await p.complete(req());
    expect(r.attempts).toBe(2);
    expect(log.lines.join("\n")).toContain('"reason":"timeout"');
    expectCleanLogs(log.lines);
  });

  it("retries once on 5xx / 429, then gives up (bounded)", async () => {
    behaviours = [status(503), status(429), okReply];
    const { p, log } = provider();
    const err = await p.complete(req()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).reason).toBe("rate_limited");
    expect(seen).toHaveLength(2);
    expectCleanLogs(log.lines); // error bodies echoing the prompt are never logged
  });

  it("401: no retry, and the cached key is dropped so a rotated key is re-fetched", async () => {
    behaviours = [status(401)];
    const key = countingKey();
    const { p } = provider(key);
    const err = await p.complete(req()).catch((e: unknown) => e);
    expect((err as LlmError).reason).toBe("auth");
    expect(seen).toHaveLength(1);
    expect(key.invalidations).toBe(1);
  });

  it("does not retry other 4xx errors", async () => {
    behaviours = [status(400)];
    const { p } = provider();
    expect(((await p.complete(req()).catch((e: unknown) => e)) as LlmError).reason).toBe(
      "http_error",
    );
    expect(seen).toHaveLength(1);
  });

  it("respects the overall deadline (no retry when too little time is left)", async () => {
    behaviours = [hang, okReply];
    const { p } = provider(countingKey(), 5_000);
    const started = Date.now();
    const err = await p.complete(req(400)).catch((e: unknown) => e);
    expect((err as LlmError).reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(seen).toHaveLength(1);
  });

  it("refuses redirects (the key must never follow one)", async () => {
    // Redirect to a path on this same fake server: if fetch followed it, we'd see /steal.
    const redirect: Behaviour = (_q, _b, res) => {
      res.writeHead(307, { location: "/steal" });
      res.end();
    };
    behaviours = [redirect, redirect];
    const { p } = provider();
    const err = await p.complete(req()).catch((e: unknown) => e);
    expect((err as LlmError).reason).toBe("network");
    expect(seen.map((s) => s.path)).toEqual([
      "/api/v4/chat/completions",
      "/api/v4/chat/completions",
    ]);
  });

  it("rejects invalid, empty and oversized responses", async () => {
    const { p } = provider();
    behaviours = [status(200, "not json")];
    expect(((await p.complete(req()).catch((e: unknown) => e)) as LlmError).reason).toBe(
      "invalid_response",
    );
    behaviours = [status(200, JSON.stringify({ choices: [{ message: { content: "  " } }] }))];
    expect(((await p.complete(req()).catch((e: unknown) => e)) as LlmError).reason).toBe(
      "invalid_response",
    );
    behaviours = [
      status(
        200,
        JSON.stringify({ choices: [{ message: { content: "x".repeat(MAX_LLM_RESPONSE_BYTES) } }] }),
      ),
    ];
    expect(((await p.complete(req()).catch((e: unknown) => e)) as LlmError).reason).toBe(
      "invalid_response",
    );
  });

  it("network failure (nothing listening) is a clean LlmError", async () => {
    const log = recordingLogger();
    const p = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:1/v1",
      model: "m",
      key: countingKey(),
      log,
      allowLoopbackHttp: true,
      sleep: () => Promise.resolve(),
    });
    const err = await p.complete(req()).catch((e: unknown) => e);
    expect((err as LlmError).reason).toBe("network");
    expect((err as Error).message).not.toContain(KEY);
  });
});

describe("completionsUrl (config checks)", () => {
  it("requires https (loopback http only on opt-in), no credentials or query", () => {
    expect(completionsUrl("https://llm.example.test/api/v4/", "glm-4.5-air").href).toBe(
      "https://llm.example.test/api/v4/chat/completions",
    );
    expect(() => completionsUrl("http://llm.example.test/v1", "m")).toThrow(/https/);
    expect(() => completionsUrl("http://127.0.0.1:8080/v1", "m")).toThrow(/https/);
    expect(completionsUrl("http://127.0.0.1:8080/v1", "m", true).protocol).toBe("http:");
    expect(() => completionsUrl("http://evil.example.test/v1", "m", true)).toThrow(/https/);
    expect(() => completionsUrl("https://u:p@llm.example.test/v1", "m")).toThrow(/credentials/);
    expect(() => completionsUrl("https://llm.example.test/v1?k=1", "m")).toThrow(/query/);
    expect(() => completionsUrl("not a url", "m")).toThrow(/valid URL/);
    expect(() => completionsUrl("https://llm.example.test/v1", "bad model\n")).toThrow(/model/);
    expect(completionsUrl("https://llm.example.test/v1", "org/model:q4@v1").host).toBe(
      "llm.example.test",
    );
  });
});

describe("key cache", () => {
  it("parses raw or {apiKey} secrets and rejects unusable values", () => {
    expect(parseApiKeySecret(` ${KEY}\n`)).toBe(KEY);
    expect(parseApiKeySecret(JSON.stringify({ apiKey: KEY }))).toBe(KEY);
    expect(parseApiKeySecret(undefined)).toBeNull();
    expect(parseApiKeySecret("short")).toBeNull();
    expect(parseApiKeySecret(`${KEY}\r\nX-Injected: 1`)).toBeNull();
    expect(parseApiKeySecret('{"other":"x"}')).toBeNull();
  });

  it("caches for the TTL, shares one in-flight fetch, re-fetches after invalidate", async () => {
    let t = 0;
    let fetches = 0;
    const src = cachedKeySource(
      () => {
        fetches++;
        return Promise.resolve(KEY);
      },
      { ttlMs: 1000, now: () => t },
    );
    await Promise.all([src.get(), src.get(), src.get()]);
    expect(fetches).toBe(1);
    t = 999;
    await src.get();
    expect(fetches).toBe(1);
    t = 1000;
    await src.get();
    expect(fetches).toBe(2);
    src.invalidate();
    await src.get();
    expect(fetches).toBe(3);
  });

  it("a missing or failing secret is `not_configured`, never the SDK error text", async () => {
    const failing = cachedKeySource(() =>
      Promise.reject(new Error("AccessDenied for arn:aws:secretsmanager:example")),
    );
    const err = await failing.get().catch((e: unknown) => e);
    expect((err as LlmError).reason).toBe("not_configured");
    expect((err as Error).message).not.toContain("arn:");
    const empty = cachedKeySource(() => Promise.resolve(undefined));
    expect(((await empty.get().catch((e: unknown) => e)) as LlmError).reason).toBe(
      "not_configured",
    );
  });
});
