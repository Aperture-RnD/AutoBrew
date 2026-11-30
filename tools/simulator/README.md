# @autobrew/simulator

Deterministic, transport-agnostic AutoBrew device simulator. No hardware exists yet, so
the web app (MSW mocks), the local stack (MQTT sim-gateway) and the test suites all run on
simulated device traffic from this package.

- **Deterministic:** seeded PRNG + simulated clock. Same scenario + seed ⇒ byte-identical stream.
- **Zero network, browser-safe:** no Node built-ins outside `src/cli.ts`.
- **Contract-true:** every valid message passes the `@autobrew/shared` zod schemas; nodes run
  the shared alert-rule reference (`computeOutputs` / `evaluateRule`, identical to
  `ab_rule_eval()` in C); the gateway follows `firmware/protocol/README.md` (command routing,
  replay rules, pairing windows, offline buffer + backfill). Deliberately invalid messages are
  labelled with the reason a correct receiver rejects them.
- **Monitor-only (ADR-0007):** outputs are indicators (`led`, `buzzer`, `rgb_led`, `display`).

## Build / run

```bash
npm run build:simulator                       # builds shared + simulator dist/ (consumers import dist)
npm run sim -- --list                         # list scenarios
npm run sim -- --scenario sensor-disconnect-reconnect --seed 1            # JSONL to stdout
npm run sim -- --scenario gateway-outage-backfill --seed 42 --out events.jsonl
npm run sim -- --scenario normal-ale-fermentation --start 2026-11-01T00:00:00.000Z --duration 2d
npm test -w tools/simulator                   # tests run against shared SOURCE (no build needed)
```

Each JSONL line is a `SimEvent` plus `iso`. The CLI self-checks the stream (valid uplinks
accepted, invalid ones rejected for exactly their `expect` reason) and exits 1 on mismatch.

## Core concepts

```ts
interface SimEvent {
  index: number;            // position in stream
  at: number;               // simulation time (epoch ms) of publication
  topic: string;            // concrete MQTT topic
  direction: 'uplink' | 'downlink';  // downlink = command the scenario issued AS THE CLOUD
  publisherId: string;      // gateway identity (cert CN) that publishes it; 'cloud' for downlink
  payload: unknown;         // JSON body ...
  raw?: string;             // ... unless the bytes aren't JSON.stringify(payload) (e.g. not JSON)
  qos: 0 | 1; retain: boolean;
  valid: boolean;           // passes schemas + every ingest check
  expect?: RejectionReason; // for invalid uplinks: 'acl_denied' | 'oversize' | 'not_json' |
                            // 'bad_topic' | 'schema' | 'id_mismatch' | 'unknown_node' | 'wrong_gateway'
  tags: string[];           // 'live','backfill','status','lwt','qos1-duplicate','out-of-order',
                            // 'stale','spoof:*','cmd:*','expect:*','node-ack','gateway-ack'
  note?: string;
}
encodePayload(e)  // exact string to publish
```

Fleet (fixed IDs, `FLEET_IDS`): gateway `gw-51a000000001` relays node A
`n-51a0000000000001` (temperature, specific_gravity, airlock_activity; outputs led + buzzer)
and node B `n-51a0000000000002` (temperature, airlock_activity, humidity; outputs rgb_led + led).
Optional unpaired node C `n-51a0000000000003` (pairing flows). `gw-51a0000000ff` is a
provisioned gateway with no nodes (spoof tests); `n-51a00000000000ee` was never provisioned.
Fake claim codes / passkeys are generated at runtime from the seed (`MockApi.labels`,
`node.spec.claimCode/passkey`) — never real values.

## Public API

| Export | Purpose |
|---|---|
| `runScenario(name \| Scenario, {seed?, startMs?, durationMs?})` → `{events, sim, fleet, scenario, endMs}` | fast-forward a whole scenario |
| `createScenario(...)` → `{sim, fleet, scenario, endMs}` | prepared, not yet run (incremental / real time) |
| `sim.advanceTo(ms)` → `SimEvent[]` | step the clock; returns the events produced |
| `sim.on(listener)` | stream events as they are produced |
| `sim.deliverCommand(topic, json)` | feed a command received from a real broker (published by the real API) |
| `sim.publishCommand(nodeId, params, opts?)` | act as the cloud (scenario scripting / tests) |
| `sim.observeCommandSeq(nodeId, seq)` | keep scenario seqs above externally issued ones |
| `startRealtime(sim, {speed?, untilMs?, onEvent})` → `{stop()}` | wall-clock playback (Node or browser) |
| `checkIngest(event, sim.bindings)` | reference broker-ACL + ingest decision (first failing reason) |
| `createMockApi(opts)` → `MockApi` | API-shaped in-memory backend (for MSW) |
| `SCENARIOS`, `SCENARIO_NAMES`, `getScenario`, `composeScenarios(name, desc, ...parts)` | library |
| `Simulation`, `VirtualNode`, `VirtualGateway`, `createFleet`, `PROFILES`, signal models | building blocks for custom scenarios |

Node responder policies (`node.responder`): `{kind:'normal'}`, `{kind:'silent'}` (timeout),
`{kind:'reject', reason}`, `{kind:'delay', ms}`. Sensor faults: push
`{ch, from, to, mode: 'disconnected'|'out_of_range'|'stuck'|'spike', value?}` onto
`node.sensorFaults`. Gateway: `disconnect()`, `reconnect()`, `setNodeLink(node, up)`,
`publishFilter` (duplicate/delay/lose deliveries). Node: `powerCycle(t)` opens the 120 s
boot pairing window.

## Usage: MSW handlers (web/, phase 2E)

```ts
import { http, HttpResponse } from 'msw';
import { createMockApi } from '@autobrew/simulator';

// Dev: simulation time follows the wall clock, 60x faster, with 6 h of history pre-rolled.
let api = createMockApi({ scenario: 'sensor-disconnect-reconnect', seed: 1,
                          clock: { kind: 'wall', speed: 60 }, prerollMs: 6 * 3_600_000 });
export const switchScenario = (name: string) => { api = createMockApi({ scenario: name, clock: { kind: 'wall', speed: 60 } }); };

export const handlers = [
  http.all('*/v1/*', async ({ request }) => {
    const url = new URL(request.url);
    const body = ['POST', 'PATCH', 'PUT'].includes(request.method) ? await request.json().catch(() => undefined) : undefined;
    const r = api.handle({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    return r.body === null ? new HttpResponse(null, { status: r.status }) : HttpResponse.json(r.body, { status: r.status });
  }),
];
```

- Responses are the shared DTOs rendered by `shared/src/api/views.ts` from items produced by
  the shared storage mapping (`applyLatestPatch`, `historyItemFromReading`, `patchesFromAck`)
  — the same functions the real ingest/API use. Errors use the uniform `ApiError` shape
  (400 validation, 404 not owned/not found, 422 capability mismatch). Every response is
  validated against its schema (`validateResponses`, default true).
- Owner = one simulated user; bonded nodes are pre-claimed (`claimed: 'all' | 'none' | ids`).
  Auth is NOT simulated here (keep mock auth in web/).
- Commands: `POST /nodes/{id}/commands` → 202 `pending` → the simulated node acks →
  `GET .../commands/{cmdId}` shows `applied`/`rejected` with **device-reported** state, or
  `timeout` after `expiresAt + COMMAND_ACK_GRACE_MS`. `startPairing` never echoes the passkey.
- Tests: use the default `clock: {kind: 'manual'}` and `api.advanceTo(ms)`; `api.store` and
  `api.dlq` expose stored items and rejected uplinks.
- Dev-only: `api.labels` gives fake claim codes/passkeys for a scenario-picker helper. Keep
  the simulator out of production bundles.

## Usage: MQTT transport (cloud/local/sim-gateway, phase 2C)

```ts
import { createScenario, startRealtime, encodePayload } from '@autobrew/simulator';
const { sim } = createScenario('gateway-outage-backfill', { seed: 1, startMs: Date.now() });
// one mTLS client per gateway identity in sim.gateways (+ FLEET_IDS.rogueGateway for spoofs)
startRealtime(sim, { speed: 1, onEvent: (e) => {
  if (e.direction !== 'uplink') return;          // downlink = scenario acting as cloud; never publish from a gateway
  clientFor(e.publisherId).publish(e.topic, encodePayload(e), { qos: e.qos, retain: e.retain });
}});
// for each gateway client: subscribe autobrew/v1/gw/<id>/node/+/cmd
onMessage((topic, buf) => { try { sim.deliverCommand(topic, JSON.parse(buf.toString('utf8'))); } catch { /* drop */ } });
```

- Acks/state produced by `deliverCommand` appear in the stream (and in `onEvent`) like any
  other uplink. Call `sim.observeCommandSeq(nodeId, seq)` if both the real API and the
  scenario issue commands to the same node.
- Expected outcomes for integration tests: `valid` events → stored (`LATEST`/`TS#`/`CMD#`);
  `expect: 'acl_denied'` → refused by Mosquitto ACL; other `expect` reasons → rule-bridge DLQ;
  `stale` → `TS#` row but `LATEST` unchanged; `qos1-duplicate` / repeated backfill → stored once.
- Gateway presence: `status` events are retained; the LWT event (`tags: ['lwt']`) is what the
  broker would publish — configure it as the client's Last Will instead of publishing it.
- Each reconnect with `setNodeLink`/`reconnect` is driven by the scenario timeline; the transport
  does not need to emulate outages (it may additionally close the socket on `disconnect` for realism).

## Usage: tests

```ts
const run = runScenario('gateway-outage-backfill', { seed: 7 });
const backfill = run.events.filter((e) => e.tags.includes('backfill'));
expect(checkIngest(run.events[0]!, run.sim.bindings)).toMatchObject({ ok: true });
```

## Scenarios

| Name | What happens | Asserted (test/scenarios.test.ts) |
|---|---|---|
| `normal-ale-fermentation` | 7 d ale, 15-min readings | SG drops ≥ 0.030, temperature in band, no alert |
| `lager-cold-ferment` | 14 d lager at 10 °C, diacetyl rest day 12 via `setRule` | ≤ 12.5 °C before rest, slower than ale, setRule acked |
| `mead-slow-ferment` | 30 d mead, OG 1.110 → dry | SG ≥ 1.100 → ≤ 1.010, 4-decimal values |
| `sensor-disconnect-reconnect` | probe out 30–50 min | fault/null + `sensor_fault` + LED on (fail-loud), then recovery |
| `sensor-fault-values` | 180 °C (out of range), 85 °C spike, stuck SG | out-of-range = fault/`sensor_out_of_range`; spike reported + alerts; stuck repeats |
| `node-offline-then-back` | node B (manual, LED on) off BLE 10–25 min | gap for B only; returns in auto with `link_loss_fallback` |
| `gateway-outage-backfill` | gateway offline 15–25 min, 30-reading buffer | LWT; no live data; original ascending timestamps before reconnect; `dropped` counts losses |
| `out-of-range-alert` | fridge failure +4.2 °C | LED on only > high, off only ≤ high − hysteresis; buzzer at peak |
| `stalled-fermentation` | node A stalls at ~40 h | last 48 h SG flat (< 0.002) above FG + 0.010; airlock < 0.5/min |
| `duplicate-and-out-of-order` | QoS 1 dups, late deliveries, repeated backfill batches | dups identical; out-of-order present; idempotent storage, LATEST = max ts |
| `spoofed-messages` | cross-gateway, wrong gateway, unknown node, ID mismatch, schema violations, oversize, not JSON, bad topic, stale, expired/replayed/duplicate/malformed commands | each fails for its `expect`; stale stored but LATEST unchanged; correct acks |
| `command-ack` | every command type on node A | one applied node ack each, reported state reflects changes |
| `command-reject` | wrong_mode, unsupported, out_of_range, node_unreachable, busy, replay, pairing_failed | reason + origin as documented |
| `command-timeout` | silent node; command queued while gateway offline | no ack (→ timeout); recovery applied; queued command acked `expired` after reconnect |
| `pairing-from-web-app` | `startPairing` + power-cycle of unbonded node C | gateway ack applied, then State + telemetry; passkey never in uplinks |

Compose: `composeScenarios('outage-plus-probe', '...', getScenario('gateway-outage-backfill'), getScenario('sensor-disconnect-reconnect'))`.
