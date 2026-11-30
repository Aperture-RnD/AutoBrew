# Phase 2B.1 — Contract revision (monitor-only, 0.0001 precision) + device simulator

**Status:** done (2026-10-27) — contracts revised (ADR-0007, ADR-0002 rev. 2, ADR-0006 rev. 2); `@autobrew/simulator` with 15 scenarios

## Why
Team decisions on 2026-10-27, after 2B merged:
1. Sensors are still undecided (stay agnostic).
2. AutoBrew is **monitor-only**: no heaters, coolers, or other actuators that act on the brew.
   The course still requires ≥2 LEDs/actuators, automatic control from readings, and
   manual override from the web app, so outputs become **indicators** driven by rules.
3. Nodes may have no physical button; pairing windows can be opened from the web app.
4. Use **0.0001** resolution (no performance cost: values stay int32).
5. No hardware yet: the web app and tests must run on simulated device traffic, including
   fault conditions such as a sensor disconnecting and reconnecting.

## Must read
`CLAUDE.md` (esp. §4.1, §4.2) · `docs/architecture.md` · ADR-0002, ADR-0004, ADR-0006 ·
`shared/src/**` · `firmware/protocol/**` · `docs/security/threat-model.md`.

## Owned paths
`shared/` · `firmware/protocol/` · `docs/api/` · `docs/architecture.md` · `docs/decisions/` ·
`docs/security/threat-model.md` · **`tools/simulator/` (new workspace)** · this brief's Status line.

## Tasks
1. **ADR-0007 Monitor-only scope.** Output kinds become indicator-only (e.g. `led`,
   `rgb_led`, `buzzer`, `display`); remove heater/cooler/relay/pump-style kinds and any
   compressor min-off-time semantics that only made sense for actuators. Rules now mean
   "drive an indicator when a channel is outside a band" (keep the generic
   channel + setpoint/band + hysteresis shape; rename fields only if it clarifies intent,
   and keep auto/manual modes and `setOutput` for manual override). Update catalog,
   schemas, tests, OpenAPI, C header, architecture doc, and threat model (removing
   actuator-misuse threats lowers risk; note what remains, e.g. alert suppression).
2. **ADR-0002 revision: 0.0001 resolution.** int32 ten-thousandths on the BLE link.
   Re-check every catalog range against |max| × 10⁴ < 2³¹ (e.g. `generic` must shrink;
   `light` at 200 000 lx still fits). Specific gravity gets 4 decimals. Update the
   C codec, host C tests, TS ↔ C table consistency tests, and MTU math if anything changed.
3. **ADR-0006 revision: pairing without a physical button.** Pairing window opened from the
   web app (owner-authenticated command → gateway → node pairing mode for a bounded time),
   LESC with a per-device static passkey printed on the device label alongside the claim
   code (entered in the web app, delivered to the gateway, never logged). Keep the button
   path as optional. Add the needed command/API contract.
4. **`tools/simulator/` (`@autobrew/simulator`)** — transport-agnostic, deterministic
   (seeded PRNG + injectable clock), zero network. It emits messages that pass the
   `shared/` schemas (and deliberately invalid ones when a scenario asks for them):
   - Virtual gateways and nodes with configurable channels (any catalog kinds) and indicator
     outputs, running the same rule semantics as firmware (auto/manual, hysteresis).
   - A command responder that produces acks with reported state, rejections, or silence
     (timeout), honoring expiry and seq/replay rules.
   - **Scenario library** (each a named, documented, composable timeline):
     `normal-ale-fermentation`, `lager-cold-ferment`, `mead-slow-ferment`,
     `sensor-disconnect-reconnect`, `sensor-fault-values`, `node-offline-then-back`,
     `gateway-outage-backfill` (≥5 min, original timestamps, `dropped` counter),
     `out-of-range-alert`, `stalled-fermentation`, `duplicate-and-out-of-order`,
     `spoofed-messages` (wrong gateway for node, unknown node, schema violations, oversize,
     stale/expired, replayed seq), `command-ack`, `command-reject`, `command-timeout`.
   - Outputs an ordered event stream `{at, topic, payload}` plus helpers to run in real time
     or fast-forward. Exports for: MSW handlers in `web/` (API-shaped snapshots built via
     `shared/` storage mapping), the MQTT sim-gateway in `cloud/local/` (phase 2C), and tests.
   - A small CLI: `npm run sim -- --scenario <name> --seed 42 --out events.jsonl`.
   - Vitest: every emitted valid message passes schemas; invalid ones fail for the
     intended reason; determinism (same seed → identical stream); each scenario's key
     property (e.g. backfill timestamps are the originals and precede reconnect).
5. Root `package.json` scripts: add `sim` and make sure `npm test` covers the new workspace.

## Definition of done / Verification
- `npm test`, `npm run lint`, `npm run typecheck` at root pass; `npm run check:contracts`
  and `npm run lint:openapi` pass; host C tests pass with `-Werror` (gcc at
  `C:\msys64\ucrt64\bin`).
- `npm run sim -- --scenario sensor-disconnect-reconnect --seed 1` prints a valid stream.
- `npm run scan:secrets` clean.
