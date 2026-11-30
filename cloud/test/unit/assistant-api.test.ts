// SPDX-License-Identifier: UNLICENSED
/**
 * POST /v1/assistant/chat through the real router (auth → body → ownership → provider →
 * rate limits → retrieval → LLM → post-processing) on the in-memory table with the mock
 * LLM. Covers tenant isolation (another user's node never reaches the prompt), the 503
 * paths, both rate limits, and that nothing sensitive is logged.
 */
import { ApiError, AssistantResponse } from "@autobrew/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { MockLlmProvider } from "../../lambdas/adapters/llm/mock-llm.ts";
import { ASSISTANT_DAILY_LIMIT, ASSISTANT_LIMIT } from "../../lambdas/core/rate-limits.ts";
import { LlmError, type LlmProvider, type LlmResult } from "../../lambdas/core/ports.ts";
import { A, ALICE, B, BOB, C, createWorld } from "../helpers/world.ts";

type World = Awaited<ReturnType<typeof createWorld>>;
let w: World;
let llm: MockLlmProvider;

const PATH = "/v1/assistant/chat";
const errCode = (r: { body: unknown }) => ApiError.parse(r.body).error.code;
const promptOf = (p: MockLlmProvider): string =>
  (p.lastRequest?.messages ?? []).map((m) => m.content).join("\n");

/** Renames a node through the API (names are what the user sees and the model cites). */
async function rename(sub: string, nodeId: string, displayName: string): Promise<void> {
  const r = await w.call("PATCH", `/v1/nodes/${nodeId}/settings`, {
    as: sub,
    body: { displayName },
  });
  expect(r.status).toBe(200);
}

beforeEach(async () => {
  w = await createWorld();
  llm = new MockLlmProvider();
  w.deps.assistant = () => Promise.resolve(llm);
  expect((await w.claim(ALICE, A)).status).toBe(201);
  expect((await w.claim(ALICE, B)).status).toBe(201);
  expect((await w.claim(BOB, C)).status).toBe(201);
  await rename(ALICE, A, "Fermenter A");
  await rename(ALICE, B, "Fermenter B");
  await rename(BOB, C, "Bob mead");
});

describe("assistantChat: tenant isolation (BOLA, threat model TB5)", () => {
  it("retrieves only the caller's nodes; another user's node never reaches the prompt", async () => {
    const r = await w.call("POST", PATH, { as: BOB, body: { message: "How warm is it?" } });
    expect(r.status).toBe(200);
    const body = AssistantResponse.parse(r.body);
    // Node C has no readings in this scenario; whatever is cited must be Bob's own node.
    for (const c of body.citations) expect(c.nodeId).toBe(C);
    const prompt = promptOf(llm);
    expect(prompt).toContain(C);
    expect(prompt).not.toContain(A);
    expect(prompt).not.toContain(B);
    expect(prompt).not.toContain("Fermenter A");
  });

  it("a scope naming another user's node is 404 and the LLM is never called", async () => {
    const r = await w.call("POST", PATH, { as: BOB, body: { message: "hi", nodeIds: [C, A] } });
    expect(r.status).toBe(404);
    expect(errCode(r)).toBe("not_found");
    expect(llm.calls).toBe(0);
  });

  it("a scope restricts retrieval to the named nodes", async () => {
    const r = await w.call("POST", PATH, {
      as: ALICE,
      body: { message: "What is the temperature?", nodeIds: [B] },
    });
    expect(r.status).toBe(200);
    expect(promptOf(llm)).not.toContain(A);
    expect(AssistantResponse.parse(r.body).citations.map((c) => c.nodeId)).toEqual([B]);
  });

  it("requires a valid token and a strict body", async () => {
    expect((await w.call("POST", PATH, { as: null, body: { message: "hi" } })).status).toBe(401);
    const extra = await w.call("POST", PATH, {
      as: ALICE,
      body: { message: "hi", tools: [{ type: "function" }] },
    });
    expect(errCode(extra)).toBe("validation_failed");
    const blank = await w.call("POST", PATH, { as: ALICE, body: { message: "  " } });
    expect(errCode(blank)).toBe("validation_failed");
    expect(llm.calls).toBe(0);
  });
});

describe("assistantChat: answers", () => {
  it("answers from retrieved data, names the device and cites stored values", async () => {
    const r = await w.call("POST", PATH, {
      as: ALICE,
      body: { message: "What is the temperature of Fermenter A?" },
    });
    expect(r.status).toBe(200);
    const body = AssistantResponse.parse(r.body);
    expect(body.dataSufficient).toBe(true);
    expect(body.model).toBe("autobrew-mock-llm");
    expect(body.answer).toContain("Fermenter A");
    expect(body.answer).toContain(A);
    const cite = body.citations.find((c) => c.nodeId === A);
    expect(cite?.fields).toContain("latest");
    const temp = cite?.values.find((v) => v.name.includes("temperature"));
    expect(temp?.value).toMatch(/^-?\d+(\.\d+)? degC$/);
    // The cited value is the stored LATEST value (rounded to the kind's precision).
    const latest = await w.store.getLatest(A);
    const stored = latest?.channels?.find((c) => c.kind === "temperature")?.value;
    expect(temp?.value).toBe(`${String(Math.round((stored ?? NaN) * 100) / 100)} degC`);
  });

  it("with no nodes on the account, says the data doesn't support it without calling the LLM", async () => {
    const r = await w.call("POST", PATH, {
      as: "0c0c0000-0000-4000-8000-000000000003",
      body: { message: "How is my beer?" },
    });
    expect(r.status).toBe(200);
    const body = AssistantResponse.parse(r.body);
    expect(body.dataSufficient).toBe(false);
    expect(body.answer).toContain("The data doesn't support that.");
    expect(llm.calls).toBe(0);
  });

  it("sends no tools and a capped token budget", async () => {
    await w.call("POST", PATH, { as: ALICE, body: { message: "status?" } });
    const req = llm.lastRequest;
    expect(req?.maxTokens).toBe(600);
    expect(Object.keys(req ?? {}).sort()).toEqual(
      ["deadlineMs", "maxTokens", "messages", "requestId", "temperature"].sort(),
    );
    expect(req?.messages.map((m) => m.role)).toEqual(["system", "user"]);
    // Nothing user- or device-controlled in the system message.
    expect(req?.messages[0]?.content).not.toContain("Fermenter A");
    expect(req?.messages[0]?.content).not.toContain("status?");
  });
});

describe("assistantChat: unavailable", () => {
  it("503 when no provider is configured, without consuming the caller's quota", async () => {
    w.deps.assistant = () => Promise.resolve(null);
    for (let i = 0; i < ASSISTANT_LIMIT.limit + 2; i++) {
      const r = await w.call("POST", PATH, { as: ALICE, body: { message: "hi" } });
      expect(errCode(r)).toBe("service_unavailable");
    }
    w.deps.assistant = () => Promise.resolve(llm);
    expect((await w.call("POST", PATH, { as: ALICE, body: { message: "hi" } })).status).toBe(200);
  });

  it("503 with a generic message when the provider fails; reason logged, question not", async () => {
    const failing: LlmProvider = {
      model: "x",
      complete: (): Promise<LlmResult> => Promise.reject(new LlmError("timeout")),
    };
    w.deps.assistant = () => Promise.resolve(failing);
    const secretQuestion = "zebra-canary-question how warm is it";
    const r = await w.call("POST", PATH, { as: ALICE, body: { message: secretQuestion } });
    expect(r.status).toBe(503);
    expect(ApiError.parse(r.body).error.message).toBe(
      "The assistant is unavailable right now. Try again later.",
    );
    const logs = w.log.lines.join("\n");
    expect(logs).toContain('"reason":"timeout"');
    expect(logs).not.toContain("zebra-canary");
  });

  it("503 when the provider factory throws (bad config)", async () => {
    w.deps.assistant = () => Promise.reject(new Error("LLM base URL must use https"));
    const r = await w.call("POST", PATH, { as: ALICE, body: { message: "hi" } });
    expect(errCode(r)).toBe("service_unavailable");
  });
});

describe("assistantChat: cost controls (ADR-0012 counters)", () => {
  it(`allows ${String(ASSISTANT_LIMIT.limit)} questions per 15 min, then 429 with Retry-After`, async () => {
    for (let i = 0; i < ASSISTANT_LIMIT.limit; i++) {
      expect((await w.call("POST", PATH, { as: ALICE, body: { message: "status?" } })).status).toBe(
        200,
      );
    }
    const r = await w.call("POST", PATH, { as: ALICE, body: { message: "status?" } });
    expect(r.status).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect(llm.calls).toBe(ASSISTANT_LIMIT.limit);
    // Per user: Bob is unaffected.
    expect((await w.call("POST", PATH, { as: BOB, body: { message: "status?" } })).status).toBe(
      200,
    );
  });

  it(`caps a user at ${String(ASSISTANT_DAILY_LIMIT.limit)} questions per day`, async () => {
    // Start at a UTC day boundary so the daily window doesn't roll over mid-test.
    w.advance(86_400_000 - (w.now() % 86_400_000));
    let ok = 0;
    for (let i = 0; i < ASSISTANT_DAILY_LIMIT.limit + 5; i++) {
      if (i > 0 && i % ASSISTANT_LIMIT.limit === 0) w.advance(ASSISTANT_LIMIT.windowMs);
      const r = await w.call("POST", PATH, { as: BOB, body: { message: "status?" } });
      if (r.status === 200) ok++;
      else expect(errCode(r)).toBe("rate_limited");
    }
    expect(ok).toBe(ASSISTANT_DAILY_LIMIT.limit);
  });
});

describe("assistantChat: logging", () => {
  it("logs IDs, counts and tokens only: never the question, prompt or answer", async () => {
    const r = await w.call("POST", PATH, {
      as: ALICE,
      body: { message: "zebra-canary-question: what is the temperature?" },
    });
    expect(r.status).toBe(200);
    const answer = AssistantResponse.parse(r.body).answer;
    const logs = w.log.lines.join("\n");
    expect(logs).toContain('"msg":"assistant answered"');
    expect(logs).toContain('"promptTokens"');
    expect(logs).not.toContain("zebra-canary");
    expect(logs).not.toContain(answer.slice(0, 40));
    expect(logs).not.toContain("DEVICE_DATA");
  });
});
