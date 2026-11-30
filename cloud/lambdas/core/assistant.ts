// SPDX-License-Identifier: UNLICENSED
/**
 * POST /assistant/chat: the read-only AI device assistant (ADR-0005). Order of gates:
 *
 *   1. body: strict `AssistantRequest` (unknown fields, blank or oversized text → 400)
 *   2. ownership: every scoped node must be the caller's (→ 404, same as other routes)
 *   3. provider configured (→ 503 without spending the caller's quota)
 *   4. rate limits per user: 20 / 15 min and 100 / day (ADR-0012 counters → 429)
 *   5. retrieval of the caller's own data (assistant-context.ts)
 *   6. one LLM completion with a capped answer budget, NO tools (assistant-prompt.ts)
 *   7. post-processing and validation against `AssistantResponse`
 *
 * Logs carry IDs, counts, latency and token usage only: never the question, the prompt,
 * the answer or the provider key.
 */
import { AssistantRequest, AssistantResponse } from "@autobrew/shared";
import { retrieveAssistantContext } from "./assistant-context.ts";
import {
  MAX_ANSWER_TOKENS,
  NOT_SUPPORTED_PHRASE,
  TEMPERATURE,
  buildAssistantMessages,
  newFenceNonce,
  processModelOutput,
} from "./assistant-prompt.ts";
import { HttpError, validationError } from "./http.ts";
import { LlmError, type ApiDeps } from "./ports.ts";
import { ASSISTANT_DAILY_LIMIT, ASSISTANT_LIMIT, enforceRateLimit } from "./rate-limits.ts";

/** Total time for the LLM call incl. its retry; API Gateway REST integrations stop at 29 s. */
export const LLM_DEADLINE_MS = 22_000;

/** 503 shown when the assistant can't answer for an infrastructure reason. */
function unavailable(
  message = "The assistant is unavailable right now. Try again later.",
): HttpError {
  return new HttpError("service_unavailable", message);
}

/**
 * Answers one question for `sub`. Throws {@link HttpError} for every client-visible failure.
 *
 * @param sub caller identity from the verified token only
 * @param body parsed JSON body (validated here)
 */
export async function answerQuestion(
  deps: ApiDeps,
  sub: string,
  body: unknown,
  requestId: string,
): Promise<AssistantResponse> {
  // 1. Strict body.
  const p = AssistantRequest.safeParse(body);
  if (!p.success) throw validationError(p.error);

  // 2. Ownership of scoped nodes BEFORE anything else, like the router does for path IDs.
  for (const nodeId of p.data.nodeIds ?? []) {
    if ((await deps.store.getOwnership(sub, nodeId)) === null) {
      throw new HttpError("not_found", "Node not found.");
    }
  }

  // 3. Provider configured? (Checked before the rate limit so a misconfiguration doesn't
  //    burn the caller's quota.)
  let provider;
  try {
    provider = deps.assistant ? await deps.assistant() : null;
  } catch (err) {
    deps.log.error("assistant provider init failed", {
      requestId,
      error: err instanceof LlmError ? err.reason : (err as Error).name,
    });
    throw unavailable();
  }
  if (!provider) throw unavailable("The assistant is not set up on this server yet.");

  // 4. Cost controls: count the question before doing any work (failures count too).
  await enforceRateLimit(deps, ASSISTANT_LIMIT, sub);
  await enforceRateLimit(deps, ASSISTANT_DAILY_LIMIT, sub);

  // 5. Retrieval first: only the caller's nodes (scope re-checked inside).
  const started = deps.now();
  const ctx = await retrieveAssistantContext(deps.store, sub, p.data.nodeIds, started);
  if (ctx.nodes.length === 0) {
    // Nothing to ground an answer in: answer without calling (or paying for) the LLM.
    return AssistantResponse.parse({
      answer: `${NOT_SUPPORTED_PHRASE} There are no nodes on your account yet. Add a node and ask again once it has reported.`,
      dataSufficient: false,
      citations: [],
      model: provider.model,
    });
  }

  // 6. One completion. A fresh nonce per request fences the untrusted device data.
  const nonce = newFenceNonce();
  const { messages, ctx: fitted } = buildAssistantMessages(ctx, p.data.message, nonce);
  let result;
  try {
    result = await provider.complete({
      messages,
      maxTokens: MAX_ANSWER_TOKENS,
      temperature: TEMPERATURE,
      deadlineMs: LLM_DEADLINE_MS,
      requestId,
    });
  } catch (err) {
    deps.log.warn("assistant completion failed", {
      requestId,
      reason: err instanceof LlmError ? err.reason : "unknown",
      status: err instanceof LlmError ? err.status : null,
      ms: deps.now() - started,
    });
    throw unavailable();
  }

  // 7. Post-process and validate what we return (defense in depth against odd output).
  const out = processModelOutput(result.text, fitted, nonce);
  deps.log.info("assistant answered", {
    requestId,
    model: result.model,
    nodes: fitted.nodes.length,
    omittedNodes: fitted.omittedNodes,
    citations: out.citations.length,
    supported: out.dataSufficient,
    attempts: result.attempts,
    promptTokens: result.usage?.promptTokens ?? null,
    completionTokens: result.usage?.completionTokens ?? null,
    ms: deps.now() - started,
  });
  const res = AssistantResponse.safeParse({ ...out, model: provider.model });
  if (!res.success) {
    deps.log.error("assistant response failed validation", {
      requestId,
      paths: res.error.issues.slice(0, 5).map((i) => i.path.join(".")),
    });
    throw unavailable();
  }
  return res.data;
}
