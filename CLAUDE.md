# CLAUDE.md — AutoBrew

AutoBrew is an IoT fermentation **monitoring** system for homebrewers (ale, beer, mead).
It is **monitor-only** (ADR-0007): it never drives heaters, coolers, pumps, or valves.
Its outputs are indicators (LEDs, buzzer) driven by rules on the readings.
It is the **ECE 513 final project** ("Make It Smart: Sense, Connect, Control") **and** a
product intended for **commercial launch as a monthly subscription**. Build every piece
as if paying customers and attackers will both use it.

- Requirements source of truth: `AutoBrewProjectRequirements.pdf`
- Full plan, phases, and schedule: `docs/PLAN.md`
- Per-phase agent briefs: `docs/agents/phase-*.md`

---

## 1. Non-negotiable rules (read first)

### 1.1 Secrets — zero tolerance
- **Never** write a password, API key, token, private key, certificate, Wi-Fi credential,
  AWS account ID, or IoT endpoint into any tracked file, commit message, log, test fixture,
  build config (`sdkconfig`, `prj.conf`, `Kconfig` defaults), or local logs.
- Local dev credentials live **only** in git-ignored `secrets/` (see `secrets/README.md`).
  Production secrets live **only** in AWS Secrets Manager / SSM, fetched at runtime.
- **Never** put secrets in `VITE_*` vars (they ship to every browser) or Lambda env vars.
- Test fixtures that need "secrets" generate fake ones **at runtime**; never commit
  realistic-looking literals.
- If you see a secret anywhere in the working tree or a tool output: stop, tell the user,
  and recommend rotation **before** any cleanup.
- Run `npm run scan:secrets` before declaring any task done (and `npm run scan:history`
  before any push). False positives are handled only by a reviewed entry in
  `tools/secret-scan/allowlist.json` (exact path + rule + fingerprint + justification) —
  never inline ignores.
- Secret regexes live in one place, `tools/hooks/claude/redact.mjs`; any rule change must
  be mirrored in `.gitleaks.toml`.
- The D2L archive is built **only** with `npm run package:submission` (scanned).

### 1.2 Zero Trust + Defense in Depth
Every layer authenticates its peer and validates its input independently. No layer trusts
the one upstream of it:
- **Node** validates every command (range, replay counter, schema) and enforces local
  its own limits no matter what the cloud says (fail-loud: a faulted sensor turns its alert
  indicator on); on link loss it falls back to automatic mode.
- **Gateway** accepts only bonded nodes (LESC + accept list) and only commands on its own
  topics; it never forwards a command to a node other than the one named in the topic.
- **IoT Core** policy restricts each gateway to `autobrew/v1/gw/${iot:Connection.Thing.ThingName}/...`.
- **API** checks the Cognito JWT **and** that the caller owns the target node on every request.
- **Web** treats API data and LLM output as untrusted: escape everything, strict CSP.
- **AI assistant** is **read-only**, gets only the caller's own data, and treats device
  data as untrusted (prompt-injection resistant). It never gets tools that change state.

### 1.3 Never do
- Commit or push credentials; `git push`, `cdk deploy`, `cdk destroy`, or flash
  hardware **without the user asking in this conversation**.
- Use wildcards in IoT policies, IAM `Resource: "*"` (unless AWS requires it, with a
  cdk-nag suppression and a reason), or CORS `*`.
- Disable TLS verification, certificate pinning, or BLE security "temporarily".
- Store auth tokens in `localStorage`/`sessionStorage`.
- Add `// eslint-disable`, `@ts-ignore`, or cdk-nag suppressions without a written reason.
- Assume a command worked: the UI shows only the **device-reported** state.
- Weaken a test to make it pass.
- Add a `.gitignore` negation for any secret-like path.

---

## 2. Local-only tooling

Personal tooling and instructions that are not part of the product live in git-ignored
local files (`CLAUDE.local.md`, `.claude/settings.local.json`). Follow them when present.

---

## 3. Standards baseline

| Area | Standards |
|---|---|
| Consumer IoT | ETSI EN 303 645, NISTIR 8259A, OWASP IoT Top 10 |
| Web / API | OWASP ASVS 4.0 L2, OWASP Top 10 + API Security Top 10, OpenAPI 3.1 |
| Cloud | AWS Well-Architected (Security pillar, IoT Lens), cdk-nag `AwsSolutions` clean |
| Supply chain | NIST SSDF (SP 800-218), pinned dependencies + lockfiles, CycloneDX SBOM, Dependabot |
| Code | TypeScript `strict`, ESLint + Prettier, SEI CERT C (firmware), clang-format, Conventional Commits, SemVer |
| UX | WCAG 2.1 AA, mobile-first responsive |
| Process | ADR per significant decision (`docs/decisions/`), STRIDE threat model (`docs/security/threat-model.md`) |

When a standard and convenience conflict, the standard wins; if it truly can't be met,
write an ADR explaining why.

---

## 4. Architecture

```
nRF52840 node A ─┐ BLE (LESC-bonded, encrypted+authenticated GATT)
nRF52840 node B ─┴─► ESP32-S3 gateway ──MQTT/TLS1.2+ mutual X.509──► AWS IoT Core
                     (flash ring buffer for offline)                     │ IoT Rule (+DLQ)
                                                                         ▼
React SPA ◄─HTTPS─ CloudFront + WAF ── API Gateway REST (Cognito authorizer, validation, throttling)
                                          │ per-route least-privilege Lambdas
                                          ▼
                        DynamoDB (KMS, PITR) · IoT publish (commands) · Secrets Manager (LLM key)
```
Local development mirrors this: Mosquitto (mTLS + ACLs mirroring the IoT policy) for IoT
Core, a rule-bridge worker for the IoT Rule, DynamoDB Local, cognito-local, and a local
API server that runs **the same Lambda handler code** (hexagonal: core logic + AWS/local adapters).

### 4.1 Conventions
- **MQTT topics:** `autobrew/v1/gw/{gatewayId}/node/{nodeId}/{telemetry|state|backfill|cmd|cmd/ack}`
  plus `autobrew/v1/gw/{gatewayId}/status` (retained; MQTT Last Will).
- **DynamoDB single table** (ADR-0003, `shared/src/storage.ts`):
  `NODE#id`/`LATEST` (current status) · `NODE#id`/`META` (gateway binding, claim hash,
  cmdSeq; GSI1 `GW#gatewayId`) · `NODE#id`/`TS#<iso8601>` (history; `src=live|backfill`)
  · `USER#sub`/`NODE#id` (ownership + owner settings) · `NODE#id`/`CMD#<id>` (command + ack state)
- **Ingest:** the IoT Rule invokes an ingest Lambda (zod validation, node↔gateway binding
  check, conditional writes) — not a direct DynamoDB action. Storage mapping functions in
  `shared/` are reused by the local rule-bridge.
- **Wire format:** MQTT/API payloads are versioned JSON (`"v": 1`; MQTT timestamps are
  epoch ms, API uses ISO-8601). The BLE link uses packed little-endian binary frames
  (ADR-0002, `firmware/protocol/include/autobrew_protocol.h`); the gateway translates.
  Schemas live **only** in `shared/` (zod → JSON Schema + TS types + OpenAPI) and
  `firmware/protocol/`. Change the schema first, then the code on both sides; run
  `npm run build:shared` and `npm run check:contracts`.
- **Command lifecycle:** JWT → ownership → zod allowlist → publish with
  `{cmdId, seq, expiresAt}` → gateway routes by `nodeId` → node validates + applies within
  its limits (gateway-executed commands such as `startPairing` never go over BLE) → `cmd/ack` with resulting reported state → UI shows ack or timeout error.
- **Node registration** requires a claim code, so a node can't be claimed by guessing its ID.
- **Offline recovery:** gateway buffers ≥5 min (target: hours) of readings in flash, each
  with `nodeId` + receive timestamp; on reconnect it publishes to `backfill` with original
  timestamps; stored as `TS#` history items, never overwriting `LATEST` with stale data.

### 4.2 Scope and agnostic design
- **Monitor-only (ADR-0007).** Output kinds are indicators only (LED, buzzer, etc.). The
  course's "automatic control" is satisfied by rules that drive indicators from readings
  (e.g., out-of-range alert LED); manual mode lets the user override an indicator from the
  web app. Never add an output kind that acts on the brew itself.
- **Precision:** values travel on BLE as int32 ten-thousandths of the canonical unit
  (0.0001 resolution, ADR-0002 rev.); every catalog range must satisfy |max| × 10⁴ < 2³¹.
- **Pairing:** nodes may have no physical button; pairing windows are opened from the web
  app (ADR-0006 rev.).
- **Simulation first:** no hardware yet. `tools/simulator/` (`@autobrew/simulator`)
  generates schema-valid device traffic from deterministic, seeded **scenarios** (normal
  fermentation, sensor disconnect/reconnect, node offline, gateway outage + backfill,
  out-of-range, duplicates, spoofed/malformed messages, command ack/reject/timeout). The
  web mocks, the local MQTT sim-gateway, and the test suites all use it.
- **Sensors/actuators are not chosen.** Nodes report generic typed **channels**
  `{ch, kind, unit, value, status}` and **outputs** `{id, kind, state, level?}`; automatic control is a
  generic alert rule (channel + trigger above/below/outside + low/high + hysteresis →
  indicator; reference: `evaluateRule` in `shared/`, `ab_rule_eval` in C). Hardware specifics live behind
  a driver HAL with a **simulated driver**. Never hard-code a sensor into the protocol,
  backend, or UI.
- **LLM is not chosen** (likely a cheap open-weight model via an OpenAI-compatible API).
  Use a provider adapter configured by base URL + model ID; the key comes from Secrets
  Manager. No vendor SDK coupling outside the adapter.

### 4.3 Brewer value
Design features around real brewing problems: knowing fermentation stays within a style's
range (ale, lager, mead profiles), out-of-range alerts, sensor-fault and stale-data
warnings, stalled-fermentation detection, batch tracking, and a timeline that stays
complete through outages.

---

## 5. Repo layout & toolchains

```
docs/        PLAN.md, architecture.md, api/openapi.yaml, security/, decisions/ (ADRs), agents/ (phase briefs)
firmware/    node-nrf52840/ (nRF Connect SDK / Zephyr) · gateway-esp32s3/ (ESP-IDF) · protocol/
shared/      zod schemas → JSON Schema + TS types (npm workspace)
cloud/       AWS CDK (TypeScript) stacks + lambdas/ + local/ (dev API server, rule-bridge)
web/         React + Vite + TypeScript SPA
tools/       secret-scan/ · simulator/ · hooks/{git,claude}/ · devca/ · provision/
secrets/     git-ignored local credentials (README only is tracked)
```
- JS/TS: npm workspaces, Node 24 LTS, lockfile committed, exact versions.
- After cloning: `npm ci` then `npm run hooks:install` (git pre-commit/commit-msg/pre-push
  secret + Conventional Commit checks).
- Firmware: nRF Connect SDK (west) for the node; ESP-IDF (idf.py) for the gateway.
- Shell: this is Windows; prefer cross-platform Node scripts over bash/PowerShell for tooling.
  Don't rewrite text files with Windows PowerShell 5.1 `Get-Content`/`Set-Content` (it
  mis-encodes UTF-8); use the Edit tool or Node.

---

## 6. Coding standards
- **Comments:** every function gets a short doc comment; non-obvious logic gets a *why*
  comment. **Device control and command routing must be thoroughly commented** (graded).
- Validate at every trust boundary with the shared schemas; reject unknown fields.
- Errors: uniform API error shape, no stack traces or internals to clients; the UI shows
  clear, actionable messages when data can't be loaded or a command fails.
- Logs: structured JSON; never log secrets, tokens, full JWTs, or personal data.
- Firmware: no dynamic allocation in hot paths, bounded buffers, check every return code,
  watchdog enabled, reconnect with exponential backoff + jitter (BLE, Wi-Fi, MQTT).
- Tests ship with features: Vitest (TS), Playwright (web e2e), ztest (Zephyr), Unity (IDF).
- Conventional Commits (`feat(gateway): ...`). Commit only when the user asks.

### Definition of done
1. Tests and lint pass; CDK synth is cdk-nag clean (when cloud is touched).
2. Secret scan clean.
3. Docs updated: `docs/api/openapi.yaml` for API changes, ADR for decisions, threat model
   for new trust boundaries, and the web **References** page for any new third-party lib/API.
4. Rubric table below still accurate.

---

## 7. Rubric traceability (ECE 513, 35 pts + 5 EC)

| Rubric item (pts) | Where | Verified by |
|---|---|---|
| Sensor nodes & auto control (3) | `firmware/node-nrf52840` | ztest + hardware demo |
| BLE & gateway (3) | node + `firmware/gateway-esp32s3` | both nodes relayed; per-node command routing |
| AWS IoT communication (3) | gateway MQTT/mTLS, `cloud/` iot stack | telemetry in IoT Core; cmd round trip |
| Cloud backend & APIs (3) | `cloud/` lambdas + API stack | integration tests; `docs/api/openapi.yaml` |
| Accounts & registration (2) | Cognito + register/login/logout + claim node | e2e tests; 401/403 on protected routes |
| Dashboard & controls (3) | `web/` dashboard, node detail | e2e: per-node view, auto/manual, reported state |
| Project pages & responsive (1) | `web/` home/team/architecture/references | Playwright at phone/tablet/desktop sizes |
| Repo, README, code quality (3) | root README, comments | review checklist |
| Pitch video (2) / Demo video (2) | README links | ≤5 min / ≤20 min |
| Documentation (5) | `docs/` + README | 5-point doc rubric checklist |
| **HTTPS (2)** | CloudFront + API Gateway TLS | no HTTP endpoints; HSTS |
| **Offline data recovery (3)** | gateway ring buffer + `backfill` | 5-min disconnect demo; backfill rows in DynamoDB |
| AI assistant (+5 EC) | `cloud/` assistant + `web/` chat | answers about both nodes + an unanswerable question |

Key deadlines: **Milestone Nov 20** (target Nov 17; needs real AWS) · **Final Dec 14** ·
server must stay up **through Dec 18**.

---

## 8. Agent phase protocol
Implementation phases are run by freshly spawned agents (see `docs/PLAN.md`).
- Read `CLAUDE.md`, `docs/PLAN.md`, and your brief `docs/agents/phase-<id>.md` first.
- Write **only** within your brief's owned directories; propose changes elsewhere instead.
- Contracts in `shared/` and `firmware/protocol/` change only through phase 2B (or an ADR).
- Finish by running the brief's verification commands and reporting: what changed, how it
  was verified, open risks, and follow-ups. Don't claim success without evidence.
