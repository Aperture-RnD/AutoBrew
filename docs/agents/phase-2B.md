# Phase 2B — Contracts (wire formats, API, BLE GATT)

**Status:** done and merged to main (2026-10-22) — `npm test`/`npm run lint`/`npm run check:artifacts` in `shared/` pass (55 tests); OpenAPI lints clean (`@redocly/cli@2.58.1`); `autobrew_protocol.h` compiles with gcc 13.2 (`-std=c11 -Wall -Wextra -Wpedantic -Wconversion`) and g++ (C++17); host codec tests pass.

## Goal
Define every interface once, so firmware, cloud, web, and tests all build against the same
versioned, sensor-agnostic contracts.

## Must read
`CLAUDE.md` §1.2, §4 · `docs/PLAN.md` Architecture/Command flow/Offline recovery ·
requirements PDF sections 7–10 and "Offline Data Recovery".

## Owned paths
`shared/` · `firmware/protocol/` · `docs/api/` · `docs/architecture.md` ·
`docs/decisions/` · `docs/security/threat-model.md` (initial version).

## Tasks
1. `shared/` npm workspace (TypeScript strict, zod). Schemas (all `.strict()`, `v: 1`):
   - Device → cloud: `Telemetry` (nodeId, gatewayId, seq, ts, channels[], outputs[], mode),
     `State`, `Backfill` (batch of readings, each with original `ts` + gateway `rxTs`),
     `CommandAck` (cmdId, result, reportedState).
   - Cloud → device: `Command` (cmdId, seq, expiresAt, type ∈ {setMode, setOutput,
     setRule, ...}) — discriminated union, bounded values.
   - Channel/output **catalog** (kind, unit, valid range) — extensible, sensor-agnostic.
   - API DTOs: node list/detail/history, claim node, settings, command request/status,
     uniform `ApiError`.
   - Identifiers: nodeId/gatewayId format (e.g., `^[a-z0-9-]{3,32}$`), claim-code format.
   - Emit JSON Schema (`npm run build -w shared`) for firmware/IoT-rule reference.
2. MQTT topic spec + IoT Rule SQL mapping (what fields land in which DynamoDB attributes,
   LATEST vs `TS#` vs backfill) in `docs/architecture.md`.
3. `docs/api/openapi.yaml` (OpenAPI 3.1): all endpoints, Cognito bearer security, request/
   response schemas derived from `shared/`, error responses (400/401/403/404/409/429/5xx).
4. `firmware/protocol/`: BLE GATT spec (custom 128-bit service UUID; characteristics for
   telemetry notify, state read/notify, command write-with-response, ack notify; all
   requiring encryption + authentication), compact on-air encoding (packed little-endian C
   structs or CBOR — pick one in an ADR, with MTU math), sequence/replay rules, and a C
   header `autobrew_protocol.h` usable by both Zephyr and ESP-IDF.
5. ADRs: ADR-0001 stack choices (NCS, ESP-IDF, CDK TS, Cognito, React), ADR-0002 on-air
   encoding, ADR-0003 DynamoDB single-table keys, ADR-0004 sensor-agnostic channel model,
   ADR-0005 LLM provider adapter (agnostic).
6. Initial STRIDE threat model per trust boundary (node↔gateway, gateway↔IoT Core,
   browser↔API, API↔data, assistant↔LLM).

## Standards
OpenAPI 3.1, JSON Schema 2020-12, OWASP API Top 10 (BOLA → ownership in every endpoint
spec), ETSI EN 303 645 §5.5 (secure communication).

## Definition of done / Verification
- `npm test -w shared` (schema accept/reject cases incl. unknown fields, out-of-range,
  oversize arrays, expired commands).
- OpenAPI lints clean (`npx @redocly/cli lint docs/api/openapi.yaml`).
- C header compiles standalone (`gcc -fsyntax-only -Wall -Wextra -std=c11`) if a compiler
  is available; otherwise note it.

## Report back
Contract summary, ADR list, open questions for sensor selection.
