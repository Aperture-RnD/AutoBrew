# Phase 4 — Full features: AI assistant, brewer features, offline demo in AWS

**Status:** 4A done in code (2026-11-30), not yet enabled in AWS. 4B and 4C not started.
May be split into parallel sub-agents (4A assistant, 4B brewer features, 4C offline/ops)
with disjoint owned paths.

**4A status (2026-11-30):** contract (`AssistantRequest` / `AssistantResponse` with cited
values, API 1.3.0), core retrieval + fenced prompt + output checks, OpenAI-compatible
adapter with the key from Secrets Manager, mock model, CDK wiring (context `llmBaseUrl` /
`llmModelId`), Assistant page, unit tests, eval suite E1 to E6 (mock model), e2e. All
described in `docs/assistant.md`. Still open: choose the provider and model, put the key,
deploy `AutoBrewAssistant` + `AutoBrewApi` + `AutoBrewWeb`, run the evals against the real
model and record its ID in the final report.

## Goal
Complete every remaining requirement and the +5 extra credit, and add the brewing features
that make AutoBrew worth a subscription.

## Must read
`CLAUDE.md` (esp. §1.2 assistant rules, §4.2 agnostic LLM) · requirements PDF "AI Device
Assistant" · `docs/security/threat-model.md`.

## Tasks
- **4A AI Device Assistant** (`cloud/` assistant stack + `web/` chat):
  provider adapter (OpenAI-compatible base URL + model ID config; key from Secrets Manager,
  cached in memory; timeouts/retries); retrieval step fetches the caller's nodes' latest +
  recent history **before** calling the LLM; system prompt requires citing the device and
  values used and saying when data doesn't support an answer; device data inside clearly
  delimited untrusted-data blocks; **no tools that mutate state**; per-user rate limits and
  token budgets; output rendered as escaped text. Eval set: questions about both nodes,
  an unanswerable question, and prompt-injection strings in device names/values.
  Document the LLM used and the data path.
- **4B Brewer features**: batches (style, yeast, start date, assigned node), fermentation
  profiles (ale/lager/mead presets → auto-rule setpoints), out-of-range alerts, stalled
  fermentation detection on the activity channel (if available), batch timeline incl.
  backfilled data.
- **4C Ops**: offline-recovery demo rehearsed in AWS; CloudWatch alarms (DLQ depth,
  Lambda errors, IoT disconnects); WAF tuned; dashboards.

## Definition of done / Verification
Assistant evals pass and are documented; all rubric rows demonstrable in AWS; secret scan clean.
