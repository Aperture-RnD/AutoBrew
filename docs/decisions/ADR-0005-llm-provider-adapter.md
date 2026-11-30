# ADR-0005: LLM provider adapter (vendor-agnostic, read-only assistant)

- **Status:** Accepted (2026-10-22) — model selection still open

## Context
The extra-credit AI Device Assistant must retrieve real readings/state before calling an
LLM, name the device it discusses, say when data doesn't support an answer, be read-only,
and the docs must name the model and explain the data path. The model is not chosen; the
likely choice is a low-cost open-weight model served through an OpenAI-compatible
Chat Completions API (hosted provider or self-hosted vLLM/llama.cpp server).

## Decision
- A single **`LlmProvider` port** in `cloud/` core:
  `complete({system, messages, maxTokens, temperature, timeoutMs}) → {text, usage, model}`.
- One adapter: **OpenAI-compatible HTTP** (`POST {baseUrl}/chat/completions`), configured
  only by `LLM_BASE_URL` and `LLM_MODEL_ID` (non-secret config, SSM parameters). The API
  key lives in **Secrets Manager**, fetched at runtime and cached in memory; never in env
  vars, code, or logs. HTTPS only, certificate verification on, request timeout, bounded
  retries with jitter. No vendor SDK outside the adapter (plain `fetch`).
- **No tools / function calling.** The assistant cannot change state; device changes keep
  using the authenticated command API.
- **Retrieval first:** the handler loads only the caller's owned nodes (ownership check),
  their `LATEST` and a bounded window of history, and passes them in a fenced block
  labelled as untrusted data. The system prompt requires citing node names/IDs and values,
  and answering "the data doesn't support that" otherwise.
- **Output handling:** validated against `AssistantResponse` (length-bounded), rendered as
  escaped plain text in the SPA. Per-user rate limit and daily token budget; prompts and
  answers are not logged with personal data.
- The configured `model` identifier is returned in every response and documented in the
  final report, satisfying "identify the LLM used".

## Alternatives considered
- Vendor SDK (OpenAI/Anthropic/Bedrock) directly in handlers: couples the code to one
  provider; switching becomes a refactor.
- Amazon Bedrock adapter: viable second adapter behind the same port (IAM auth, no key);
  not chosen now because the target open-weight model may not be on Bedrock.
- Giving the LLM query tools: increases prompt-injection blast radius; retrieval is cheap
  and bounded, so pre-fetching is simpler and safer.

## Consequences
- Switching models/providers is configuration (base URL + model ID + secret).
- Prompt-injection via device names/labels is mitigated by label validation (no control
  characters), fencing, no tools, and escaped rendering; residual risk tracked in the
  threat model (assistant ↔ LLM boundary).
- Open question: final model choice and provider data-retention terms.

## Note (2026-11-30, phase 5A): how 4A implemented this

The decision stands. Three details changed during phase 4A and are recorded here instead of
editing the text above:

- **Configuration:** the base URL and model ID are CDK context values `llmBaseUrl` and
  `llmModelId` (set in `cloud/cdk.json` or with `-c`), not SSM parameters. Synth rejects a
  non-HTTPS URL and requires both or neither. Without them the route answers 503.
- **Key:** the API key is the `LlmApiKey` secret in Secrets Manager (stack
  `AutoBrewAssistant`, customer managed KMS key). The Lambda gets only the secret's ARN, caches
  the value in memory for 5 minutes and drops it on a 401.
- **Budget:** the per-user limits count questions, not tokens: 20 per 15 minutes and 100 per
  day (ADR-0012 counters), plus a 600 token cap per answer and a 24 000 character cap on the
  device data in each prompt.

The model is still not chosen, so the assistant is not enabled in AWS yet. When it is, the
model ID goes into `docs/final-report.md` and the README. Details: `docs/assistant.md`.

