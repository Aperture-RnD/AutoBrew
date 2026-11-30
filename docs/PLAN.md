# AutoBrew — Project Plan

## Context
AutoBrew is a fermentation monitoring and control system for homebrewers who make ale, beer, and mead. It is the ECE 513 final project ("Make It Smart: Sense, Connect, Control") and is being designed for a possible commercial launch as a monthly subscription. Security is a primary requirement: secure by default, Zero Trust, Defense in Depth, and **industry best practice everywhere**. The repo `C:\Projects\AutoBrew` holds only the requirements PDF. It is not a git repo yet.

**Decisions:**
- **Firmware:** NCS/Zephyr on the nRF52840 and ESP-IDF on the ESP32-S3.
- **Cloud:** AWS CDK in TypeScript, Cognito, TypeScript Lambdas, and a React + Vite app on S3 + CloudFront.
- **Agnostic for now:** sensors/actuators and the LLM. The LLM will most likely be a cheap open-weight model behind an OpenAI-compatible API.
- **Local first:** Docker Desktop will be installed. Boards are on hand.
- **Agents:** each implementation phase is run by a freshly spawned agent with a targeted brief.

**Local toolchain:**
- Installed: Node 24, git, Python 3.14, and OpenSSL (msys64).
- Missing: Docker, gitleaks, AWS CLI/CDK, west/NCS, and ESP-IDF. Missing tools get installed per phase, with the user confirming each install.

## Requirements summary (from the PDF)
- **Due dates:**
  - **Milestone due Nov 20**, worth +3 extra credit. It needs register/login, one node reading a sensor with an auto rule, the BLE → gateway → IoT Core → DynamoDB → web path, and a video of 5 minutes or less. **This needs real AWS**, so the AWS deploy has to land before the milestone.
  - **Final due Dec 14.** Late submissions until Dec 16 lose 10 points.
  - **The server must stay up until at least Dec 18.**
- **Rubric (ECE 513, 35 points total):**

  | Rubric item | Points |
  |---|---|
  | Nodes and auto control | 3 |
  | BLE and gateway | 3 |
  | IoT Core MQTT/TLS | 3 |
  | Backend and APIs | 3 |
  | Accounts and registration | 2 |
  | Dashboard and controls | 3 |
  | Project pages and responsive design | 1 |
  | Repo, README, and comments | 3 |
  | Pitch video | 2 |
  | Demo video | 2 |
  | Documentation | 5 |
  | HTTPS | 2 |
  | Offline recovery | 3 |
  | AI assistant (extra credit) | +5 |

- **Hard rules:**
  - Each node has a unique ID.
  - A command to one node never changes another node.
  - The UI shows *reported* state, never an assumed one.
  - The UI gives clear error feedback.
  - BLE, Wi-Fi, and MQTT reconnect on their own.
  - Topics identify the node.
  - IoT rule → DynamoDB, and each record identifies its node.
  - Auth is required on the add-node, settings, and command endpoints.
  - **No passwords, keys, or certificates in the repo.**
  - Code has meaningful comments.
  - The repo has API docs.
  - The app has home/team/architecture pages and a references page.
- **Offline recovery (513):**
  - The gateway buffers readings for at least 5 minutes, each with device ID and receive time.
  - On reconnect it uploads them with their original timestamps.
  - They are stored as individual historical records, kept separate from "latest" status.
  - The demo includes a live 5-minute disconnect.
- **AI assistant:**
  - Fetches real readings and state first.
  - Names the device it is talking about.
  - Says "the data doesn't support that" when it can't answer.
  - Is read-only.
  - The docs name the LLM and explain the data path.
- **Docs (5 points):** sections on implementation, file descriptions, results, at least 5 lessons, at least 5 challenges, a contributions table (100% per component), and references.
- **Submission:** a git repo plus a single D2L archive, cleaned of installed modules. The README includes links, a demo login, and the videos.

## Standards baseline (followed everywhere)
| Area | Standard |
|---|---|
| Consumer IoT | ETSI EN 303 645, NISTIR 8259A, OWASP IoT Top 10 |
| Web and API | OWASP ASVS 4.0 Level 2, OWASP Top 10 and API Security Top 10, OpenAPI 3.1 |
| Cloud | AWS Well-Architected Security Pillar and IoT Lens, cdk-nag AwsSolutions |
| Supply chain | NIST SSDF (SP 800-218), CycloneDX SBOM, pinned versions, Dependabot, SLSA-style CI provenance where practical |
| Code | TypeScript `strict`, ESLint and Prettier, SEI CERT C for firmware, clang-format (Zephyr and IDF styles), Conventional Commits, SemVer |
| UX | WCAG 2.1 AA, mobile-first responsive design |
| Process | ADRs for decisions, STRIDE threat model per trust boundary, tests with every feature |

## Architecture (sensor- and LLM-agnostic)
```
nRF52840 node A ─┐ BLE (LESC-bonded, encrypted+authenticated GATT)
nRF52840 node B ─┴─► ESP32-S3 gateway ──MQTT / TLS1.2+ mutual X.509──► AWS IoT Core  (local: Mosquitto mTLS)
                     (flash ring buffer)                                 │ IoT Rule (local: rule-bridge worker)
                                                                         ▼
React SPA ◄─HTTPS─ CloudFront+WAF ── API Gateway REST (Cognito authorizer, validation, throttling, WAF)
                                        │ per-route least-privilege Lambdas (hexagonal: core + AWS/local adapters)
                                        ▼
                              DynamoDB (KMS, PITR)   (local: DynamoDB Local)  · Cognito (local: cognito-local)
```

**Data model.** Nodes report typed **channels** (`{ch, kind, unit, value}`) and **outputs** (`{id, kind, state}`). Auto control is a generic rule: channel, setpoint, and hysteresis drive an output. The UI renders whatever channels a node advertises. Adding sensors later only needs a driver and a catalog entry.

**Brewer-facing value.** Batches with style-based fermentation profiles (ale, lager, mead), out-of-range alerts, stalled-fermentation detection, and a batch timeline that survives outages.

**Topics.** The prefix is `autobrew/v1/gw/{gatewayId}/node/{nodeId}/`, followed by one of:
- `telemetry`
- `state`
- `backfill`
- `cmd`
- `cmd/ack`

**DynamoDB (single table).**

| Key | Item |
|---|---|
| `NODE#id` / `LATEST` | Current status |
| `NODE#id` / `TS#<iso>` | Historical reading; backfilled ones are marked `src=backfill` |
| `USER#sub` / `NODE#id` | Ownership |
| `NODE#id` / `CMD#<id>` | Command record |

**Command flow.**
1. JWT check.
2. Ownership check.
3. Zod allowlist validation.
4. Publish to the node's `cmd` topic with a correlation ID, sequence number, and expiry.
5. The gateway routes the command by `nodeId`.
6. The node validates it and enforces its local safety limits.
7. The node acks.
8. The UI shows the reported state, or a timeout error.

## Security baseline (Zero Trust and Defense in Depth)
- **Node:**
  - LESC bonding plus an accept-list.
  - Encrypted, authenticated GATT.
  - Commands are range-checked and checked against a replay counter.
  - **Local safety interlocks always hold.**
  - The node falls back to auto mode if the link is lost.
  - MCUboot signed images, and APPROTECT on in production builds.
- **Gateway:**
  - Secure Boot v2, flash encryption, and encrypted NVS.
  - Per-device X.509, with the key in the DS peripheral where possible.
  - Wi-Fi provisioning over BLE `wifi_provisioning` (security2).
  - Dev credentials are flashed from the git-ignored `secrets/` only.
- **IoT Core:** a certificate per Thing, a policy restricted to `${iot:Connection.Thing.ThingName}` topics, rule SQL that validates shape, and an error action to a DLQ.
- **API:**
  - Cognito (SRP, optional TOTP MFA).
  - Schema validation, WAF, and throttling.
  - Least-privilege IAM per function.
  - **Node claim codes** stop anyone from claiming a node by guessing its ID.
  - Uniform errors.
- **Web:**
  - HSTS and a strict CSP with no inline scripts.
  - Tokens in memory, not localStorage.
  - All output escaped, including LLM text.
- **Data:** KMS encryption, PITR, and telemetry TTL. No secrets or PII in logs. CloudTrail on.
- **AI assistant:**
  - Reads only the caller's own nodes.
  - Data is fenced off as untrusted in the prompt.
  - No mutating tools.
  - Per-user rate and token limits.
  - An OpenAI-compatible adapter configured by URL and model ID, with the key fetched from Secrets Manager at runtime.

## Credential-leak tooling (built alongside the app)
- **Ignore rules and the `secrets/` convention:** `.gitignore` covers `*.pem`, `*.key`, `*.crt`, `.env*`, `sdkconfig`, `cdk.context.json`, `cdk.out/`, `node_modules/`, `build/`, and `dist/`. `secrets/` keeps only a README.
- **gitleaks**, pinned, with custom rules for IoT endpoints, account IDs, PEM, Wi-Fi in Kconfig/sdkconfig, OpenAI-style/GLM keys, Cognito secrets, and JWTs.
- **Custom `tools/secret-scan/`**, written in TypeScript with no network calls. It scans:
  - The working tree and git history.
  - The web `dist/` bundle, including `VITE_*` leaks.
  - Strings in firmware `.bin`/`.hex` files.
  - The submission zip.

  It uses regex, entropy, a forbidden-filename list, and a reviewed allowlist. Its fake secrets are generated at test runtime.
- **Enforcement points:**
  - git `pre-commit` and `pre-push` hooks.
  - GitHub Actions: gitleaks, the scanner, `npm audit`, Semgrep, and cdk-nag.
  - GitHub push protection.
  - A Claude `PreToolUse` hook that blocks Write/Edit content containing secrets.
  - `permissions.deny` on reading `secrets/**`, `*.pem`, and `.env*`.
  - `npm run package:submission`, which builds the archive with `git archive` and then scans it.

## Repo layout (npm workspaces)
```
CLAUDE.md README.md .gitignore .gitleaks.toml .editorconfig docker-compose.yml
docs/      PLAN.md architecture.md api/openapi.yaml security/threat-model.md decisions/ADR-*.md hardware.md agents/phase-*.md
firmware/  node-nrf52840/ (Zephyr) · gateway-esp32s3/ (ESP-IDF) · protocol/ (GATT + wire-format spec)
shared/    zod schemas → JSON Schema + TS types (single source of truth for wire/API contracts)
cloud/     CDK app (auth, data, iot, api, web, assistant stacks) · lambdas/ (core + adapters) · local/ (dev API server, rule-bridge)
web/       React + Vite + TS SPA
tools/     secret-scan/ · hooks/{git,claude}/ · devca/ (openssl local CA → secrets/) · provision/
secrets/   git-ignored
.github/workflows/  .claude/settings.json
```

## Implementation phases
Each phase is run by a **new agent**. Its brief lives at `docs/agents/phase-<id>.md` and gives:
- Goal.
- Must-read files (CLAUDE.md is always loaded; plus the relevant spec, ADR, and schema files).
- **Owned directories.** The agent writes only there.
- Inputs and contracts it depends on.
- Standards to apply.
- Definition of done.
- Verification commands.

Agents that write code in parallel get `isolation: "worktree"`. I review each agent's diff and run its verification before the next phase depends on it.

| Phase | Owner dirs | Depends on | Done when |
|---|---|---|---|
| **1 Foundation** (this session, me) | root, `docs/`, `tools/hooks/claude/`, `.claude/` | — | git init; CLAUDE.md, PLAN.md, phase briefs, `.gitignore`, `secrets/README`, settings deny rules |
| **2A Secret-scan and CI** | `tools/secret-scan/`, `tools/hooks/git/`, `.gitleaks.toml`, `.github/` | 1 | Scanner tests pass; a seeded fake key fails a commit; CI workflow lints locally (`actionlint`); PreToolUse blocker active |
| **2B Contracts** | `shared/`, `firmware/protocol/`, `docs/api/`, ADRs | 1 | Zod schemas for telemetry, state, backfill, cmd, ack, and API DTOs; JSON Schema emitted; OpenAPI 3.1 spec; GATT service/characteristic spec; topic spec; tests |
| **2C Local stack** | `docker-compose.yml`, `tools/devca/`, `cloud/local/` | 2B, Docker installed | `docker compose up` brings up DynamoDB Local, Mosquitto (mTLS only, per-client ACLs that mirror the IoT policy), and cognito-local; a dev CA plus gateway/client certs are generated into `secrets/`; the rule-bridge writes MQTT messages to the table with the same mapping as the IoT Rule; seed script |
| **2D Backend and IaC** | `cloud/` (except `local/`) | 2B, 2C | Hexagonal Lambda handlers (register-node/claim, list, latest, history, settings, mode, cmd, cmd-status); aws-jwt-verify; local API server runs the same handlers; CDK stacks **synth clean with cdk-nag** (no deploy); unit and integration tests against compose |
| **2E Web app** | `web/` | 2B (MSW mocks), then 2D | Register/confirm/login/logout/MFA, dashboard per node, node detail and history chart, claim node, auto/manual settings, commands that show acked state and errors, home/team/architecture/references pages; responsive; WCAG 2.1 AA; CSP-safe; HTTPS locally via dev CA; Vitest and Playwright pass |
| **2F Node firmware** | `firmware/node-nrf52840/` | 2B | Sensor HAL (driver-agnostic, with a simulated driver), channel model, generic hysteresis auto rule, LESC peripheral GATT, command handling with replay and range checks, safety interlocks, link-loss → auto; ztest unit tests; flashed and verified on a board |
| **2G Gateway firmware** | `firmware/gateway-esp32s3/` | 2B, 2C | BLE central for 2 nodes with ID-based routing; MQTT mTLS to the local Mosquitto; at least 5 minutes of flash ring buffer plus timestamped backfill; SNTP; exponential-backoff reconnect for BLE, Wi-Fi, and MQTT; Unity tests; works on hardware |
| **2H Local E2E** | `tests/e2e/`, docs | 2C–2G | Full local loop on hardware: reading → dashboard, command → ack → reported state, 5-minute offline buffer → backfill shown as history; scripted demo checklist |
| **3 AWS deploy** (needs AWS account and credentials, set up by the user) | `cloud/`, `tools/provision/` | 2H | CDK deploy to a dev account; IoT Thing, certificate, and policy provisioned into `secrets/`; gateway pointed at IoT Core; CloudFront HTTPS live; milestone flow verified in AWS by **Nov 13**; **milestone video and scanned archive by Nov 17** |
| **4 Full features** | per area | 3 | AI assistant (provider adapter, read-only data retrieval, refusal on unsupported questions, limits), brewer features (batches, profiles, alerts), offline demo in AWS, WAF and alarms |
| **5 Hardening and ship** | all | 4 | Security review (`/security-review`, threat-model refresh, ASVS checklist), SBOM, docs to the 5-point rubric, README, pitch and demo videos, `package:submission` scan clean by **Dec 12**; stack stays up through Dec 18 |

**Parallelism:**
- 2A and 2B run in parallel after phase 1.
- After 2B: 2C, 2E (against MSW mocks), and 2F run in parallel.
- 2D and 2G start once 2C is up.

**User actions to plan for:**
- Install Docker Desktop (WSL2), plus the nRF Connect SDK and ESP-IDF toolchains, before 2C, 2F, and 2G. I'll provide the exact commands.
- Set up the AWS account, IAM Identity Center, and a budget alarm before phase 3.
- Pick sensors before hardware bring-up in 2F. Until then the simulated driver keeps work moving.

## Phase 1 scope (completed 2026-10-20)
1. `git init -b main` (local only, no remote).
2. Write `CLAUDE.md`, with these sections:
   - Mission and users (homebrewers making ale, beer, and mead; commercial intent).
   - **Non-negotiable security rules.**
   - The standards baseline.
   - A rubric traceability table: requirement → location → verification.
   - Architecture, topic, and table conventions.
   - Sensor/LLM-agnostic rules.
   - Repo layout and toolchains.
   - Coding standards, with meaningful comments required on device control and command routing.
   - The agent-phase protocol: read the brief, stay in owned dirs, report a summary.
   - Definition of done: tests pass, scan clean, docs, OpenAPI, and the references page updated.
   - Deadlines.
   - A **"never do" list**: commit credentials, use wildcard IoT policies or CORS `*`, put secrets in `VITE_*` or Lambda env, give the assistant mutating tools, disable TLS verification, or push/deploy without being asked.
3. Write `docs/PLAN.md` (this plan) and `docs/agents/phase-2A.md` … `phase-5.md`.
4. Write `.gitignore` and `secrets/README.md`.
5. Add the secret-blocking hook (`tools/hooks/claude/block-secrets.mjs`, rules in `redact.mjs`) and the Read deny rules in `.claude/settings.json`.

## Verification (phase 1)
- **Deny rules:** reading a dummy `secrets/test.pem` is blocked.
- **Ignore rules:** `git check-ignore -v secrets/x.pem sdkconfig .env web/dist/x` matches every path.
- **Rubric coverage:** each rubric row in CLAUDE.md maps to a phase and a verification step.
