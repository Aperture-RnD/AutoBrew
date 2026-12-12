# AutoBrew architecture and data contracts

This document is the human-readable map of every interface. The machine-readable sources
of truth are:

| Contract                                                              | Source of truth                                       | Generated / derived                   |
| --------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------- |
| MQTT JSON messages, catalog, IDs, topics, DynamoDB mapping, REST DTOs | `shared/src` (zod)                                    | `shared/json-schema/*.json`, TS types |
| REST API                                                              | `shared/src/api` (route table + DTOs)                 | `docs/api/openapi.yaml`               |
| BLE GATT + binary frames                                              | `firmware/protocol/README.md` + `autobrew_protocol.h` | —                                     |

`shared/test` fails if the generated files are stale or if the C header's code tables
disagree with the TypeScript catalog. Change the schema first, then the code on both sides.

## 1. System overview

```
nRF52840 node A ─┐ BLE (LESC level 4, bonded, accept list) — binary frames (ADR-0002)
nRF52840 node B ─┴─► ESP32-S3 gateway ──MQTT 5/TLS 1.2+, mutual X.509──► AWS IoT Core
                     flash ring buffer (offline)                              │ IoT Rule (+ SQS DLQ)
                                                                              ▼
React SPA ◄─HTTPS─ CloudFront ── API Gateway REST + regional WAF ── Lambdas ── DynamoDB (single table)
                                   (Cognito JWT)                          │
                                                                          └─► IoT Data publish (cmd topic)
```

Trust boundaries and threats: [`security/threat-model.md`](security/threat-model.md).
Decisions: [`decisions/`](decisions/).

Deployed setup (updated 2026-11-30): everything runs in one AWS Region, us-east-2
(ADR-0013). The gateway uses MQTT 5 (esp-mqtt) so it can see PUBACK and SUBACK reason codes
from IoT Core. There is no CloudFront-scope WAF, because AWS only allows that in us-east-1;
the API keeps its regional WAF, throttling and the Cognito authorizer. The AI assistant
(section 10) is merged but not enabled in AWS yet: it answers 503 until an LLM provider is
chosen, configured and its key is stored. A worked example of the whole flow is in
the [Readme](../Readme.md).

## 2. Sensor-agnostic, monitor-only data model (ADR-0004, ADR-0007)

AutoBrew **monitors**; it never heats, cools, pumps or switches anything that acts on the
brew. Outputs are indicators that tell the brewer something.

- **Channel** `{ch, kind, unit, value, status}` — `ch` 0..7, `kind` from the catalog
  (`temperature`, `humidity`, `pressure`, `vessel_pressure`, `specific_gravity`, `co2`,
  `airlock_activity`, `ph`, `light`, `voltage`, `generic`), `unit` = the kind's single
  canonical SI unit, `value` within the kind's plausible range at **0.0001 resolution**
  (≤ 4 decimals, |v| ≤ 200 000; ADR-0002 rev. 2) or `null` with `status: "fault"`.
- **Output** (indicator) `{id, kind, state, level?}` — `id` 0..3, `kind` `led` | `buzzer` |
  `rgb_led` | `display`, `state` `on|off`, `level` 1–100 % (brightness/volume) only for
  `led`, `rgb_led`, `display` while on.
- **Rule** (alert rule) `{output, ch, trigger: above|below|outside, low, high, hysteresis,
enabled}` — one per indicator. On when `v > high` (above), `v < low` (below) or either
  (outside); off once back inside by ≥ `hysteresis`; unchanged in between; **on if the
  channel is faulted** (fail-loud). Reference: `evaluateRule()` (TS) = `ab_rule_eval()` (C).
- **Capabilities** — the channels and indicators a node has. The UI renders exactly these.
- **Mode** `auto` (rules drive indicators) | `manual` (indicators hold the `setOutput`
  override; reverts to auto on link loss); **faults** — bounded set of flags
  (`sensor_fault`, `sensor_out_of_range`, `output_fault`, `link_loss_fallback`, …).

Adding a sensor = a node driver + (only for a new physical quantity) one catalog entry in
`shared/src/catalog.ts` **and** `autobrew_protocol.h`. No backend or UI change.

## 3. Identifiers

| ID              | Format                                                                 | Example                | Notes                                                     |
| --------------- | ---------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------- |
| nodeId          | `^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$`; derived `n-` + 16 hex of FICR UID | `n-1a2b3c4d5e6f7081`   | shown by `autobrew label` on the USB console              |
| gatewayId       | same alphabet; derived `gw-` + 12 hex of factory MAC                   | `gw-a1b2c3d4e5f6`      | = IoT Thing name = cert CN                                |
| cmdId / batchId | lower-case UUID v4 or v7                                               | `0f8fad5b-d9cb-469f-…` | 16 raw bytes on BLE                                       |
| claim code      | 16 Crockford base32 symbols, `XXXX-XXXX-XXXX-XXXX` (80 bits)           | `7KQ2-M9XD-4HPT-B0ZR`  | issued by `npm run provision`; stored only as scrypt hash |

The ID alphabet excludes `/`, `+`, `#`, so IDs can't inject MQTT topic levels/wildcards or
DynamoDB key delimiters.

## 4. MQTT topics

```
autobrew/v1/gw/{gatewayId}/node/{nodeId}/telemetry   gateway → cloud  QoS 1  Telemetry
autobrew/v1/gw/{gatewayId}/node/{nodeId}/state       gateway → cloud  QoS 1  State
autobrew/v1/gw/{gatewayId}/node/{nodeId}/backfill    gateway → cloud  QoS 1  Backfill
autobrew/v1/gw/{gatewayId}/node/{nodeId}/cmd         cloud → gateway  QoS 1  Command
autobrew/v1/gw/{gatewayId}/node/{nodeId}/cmd/ack     gateway → cloud  QoS 1  CommandAck
autobrew/v1/gw/{gatewayId}/status                    gateway → cloud  QoS 1, retained, LWT  GatewayStatus
```

`topic(n)` levels for IoT SQL: 1 `autobrew` · 2 `v1` · 3 `gw` · 4 gatewayId · 5 `node` ·
6 nodeId · 7 kind (`cmd/ack` → 7 `cmd`, 8 `ack`).

Payload rules (all in `shared/src/device`): JSON, UTF-8, `"v": 1`, strict (unknown fields
rejected), every number/string/array bounded. Timestamps on MQTT are integer epoch **ms**
UTC (`ts` = sampling time, `rxTs` = gateway receive time); the cloud converts to ISO-8601
for keys and the API. Body `gatewayId`/`nodeId` must equal the topic's — ingest rejects
mismatches.

### IoT policy (per gateway, no wildcards on other gateways)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "iot:Connect",
      "Resource": "arn:aws:iot:<region>:<account-id>:client/${iot:Connection.Thing.ThingName}",
      "Condition": { "Bool": { "iot:Connection.Thing.IsAttached": "true" } }
    },
    {
      "Effect": "Allow",
      "Action": "iot:Publish",
      "Resource": [
        "arn:aws:iot:<region>:<account-id>:topic/autobrew/v1/gw/${iot:Connection.Thing.ThingName}/node/*/telemetry",
        "arn:aws:iot:<region>:<account-id>:topic/autobrew/v1/gw/${iot:Connection.Thing.ThingName}/node/*/state",
        "arn:aws:iot:<region>:<account-id>:topic/autobrew/v1/gw/${iot:Connection.Thing.ThingName}/node/*/backfill",
        "arn:aws:iot:<region>:<account-id>:topic/autobrew/v1/gw/${iot:Connection.Thing.ThingName}/node/*/cmd/ack",
        "arn:aws:iot:<region>:<account-id>:topic/autobrew/v1/gw/${iot:Connection.Thing.ThingName}/status"
      ]
    },
    {
      "Effect": "Allow",
      "Action": "iot:Subscribe",
      "Resource": "arn:aws:iot:<region>:<account-id>:topicfilter/autobrew/v1/gw/${iot:Connection.Thing.ThingName}/node/+/cmd"
    },
    {
      "Effect": "Allow",
      "Action": "iot:Receive",
      "Resource": "arn:aws:iot:<region>:<account-id>:topic/autobrew/v1/gw/${iot:Connection.Thing.ThingName}/node/*/cmd"
    }
  ]
}
```

The `node/*` segment is scoped under the gateway's own Thing name: a gateway can only
speak for nodes it relays, and ingest additionally checks the node is **bound** to that
gateway (§6). The gateway cannot publish `cmd` (only the cloud can). Mosquitto ACLs in the
local stack mirror this.

## 5. IoT Rule → ingest

One rule per uplink kind keeps SQL simple and failures isolated. All four invoke the
**ingest Lambda**, which validates with the zod schemas and performs the conditional
writes the rule's DynamoDB action cannot express. Error action → SQS DLQ.

```sql
-- autobrew_telemetry (likewise _state, _backfill, _ack, _status with their topic filter)
SELECT encode(*, 'base64') AS payloadB64, topic() AS topic, timestamp() AS brokerRxMs
FROM 'autobrew/v1/gw/+/node/+/telemetry'

-- autobrew_presence (ADR-0010): IoT Core lifecycle events, the online/offline source of truth
SELECT clientId, timestamp, eventType, versionNumber, disconnectReason
FROM '$aws/events/presence/+/+'
```

The rule forwards the raw payload bytes (base64), so the ingest Lambda
(`cloud/lambdas/handlers/ingest.ts`) runs the size cap, strict UTF-8 and strict JSON
parse on exactly what the gateway sent, and uses `brokerRxMs` as `ingestedAt`. The local
**rule-bridge** subscribes to the same filters and calls the SAME core
(`cloud/lambdas/core/ingest.ts`). Rejections go to the SQS DLQ (bounded, redacted entry);
store errors fail the invocation (2 async retries, then the DLQ as on-failure destination);
the rules' error action is the same DLQ. Gateway `status` runs in `lifecycle` mode in AWS
(detail only) and in `status` mode locally (status + Last Will decide online/offline).

Ingest processing (identical locally and in AWS):

1. `parseTopic(topic)` (shared) — must be a contract topic; else DLQ.
2. Reject payloads over `MAX_WIRE_PAYLOAD_BYTES` (64 KiB) before JSON parsing; parse the
   payload with the schema for the topic kind; else DLQ (no partial writes).
3. Body IDs == topic IDs; else DLQ.
4. `GetItem NODE#<nodeId>/META`: node must exist and `META.gatewayId == gatewayId`
   (binding); else DLQ + metric (possible spoofing by a compromised gateway).
5. Map with the pure functions in `shared/src/storage.ts` and write (§6).

## 6. DynamoDB single table (ADR-0003)

Table `AutoBrew`, keys `pk` (S) / `sk` (S), KMS CMK, PITR, TTL attribute `ttl`.

| pk                 | sk                  | Written by                                                  | Content                                                                                                              |
| ------------------ | ------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `NODE#<nodeId>`    | `META`              | provisioning tool                                           | `gatewayId` binding, `claimCodeHash`, `ownerSub?`, `cmdSeq` counter, `gsi1pk=GW#<gatewayId>`, `gsi1sk=NODE#<nodeId>` |
| `NODE#<nodeId>`    | `LATEST`            | ingest (telemetry, state, node ack)                         | current readings, control, device config, `lastSeenAt`                                                               |
| `NODE#<nodeId>`    | `TS#<iso8601 ms>`   | ingest (telemetry, backfill)                                | one reading; `src=live\|backfill`, `ts`, `rxTs`, `ingestedAt`, `ttl` (+400 d)                                        |
| `NODE#<nodeId>`    | `CMD#<cmdId>`       | API (create), ingest (ack)                                  | command, `status`, `reason`, `reportedState`, `ttl` (+30 d)                                                          |
| `USER#<sub>`       | `NODE#<nodeId>`     | API (claim/release/settings)                                | ownership edge + owner's settings (display name, labels)                                                             |
| `GW#<gatewayId>`   | `STATUS`            | ingest (presence events in AWS; status + Last Will locally) | `online`, `since`, `onlineTsMs`, `onlineSource` · `fw`, `buffered`, `nodes`, `detailTsMs` · `lastSeenAt` (ADR-0010)  |
| `GW#<gatewayId>`   | `EV#<iso8601 ms>`   | ingest (on an online/offline transition)                    | `online`, `ts`, `source`, `buffered?`, `reason?`, `ttl` (+90 d)                                                      |
| `RL#<bucket>#<id>` | `W#<windowStartMs>` | API (rate limits, ADR-0012)                                 | `count`, `ttl` (window end + 1 d)                                                                                    |

GSI1 (sparse, META only): `gsi1pk`/`gsi1sk` — nodes bound to a gateway.

### Message → item mapping

| Message                                         | Items                                                                                                             | Condition (prevents stale overwrite / duplicates)                                             |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Telemetry                                       | `TS#<iso(ts)>` (`src=live`)                                                                                       | `attribute_not_exists(sk)` — idempotent on QoS 1 redelivery                                   |
|                                                 | `LATEST` readings group (`tsMs, ts, rxTs, seq, channels`)                                                         | `attribute_not_exists(tsMs) OR tsMs < :ts`                                                    |
|                                                 | `LATEST` control group (`controlTsMs, mode, outputs, faults`)                                                     | `attribute_not_exists(controlTsMs) OR controlTsMs < :ts`                                      |
| State                                           | `LATEST` state group (`stateTsMs, fw, proto, caps, rules, reportIntervalS, cmdSeqReported`) + control group       | same pattern on `stateTsMs` / `controlTsMs`; also `META.cmdSeq = max(cmdSeq, cmdSeqReported)` |
| Backfill                                        | one `TS#<iso(ts)>` per reading, `src=backfill`, `batchId`                                                         | `attribute_not_exists(sk)`; **never touches LATEST**                                          |
| CommandAck (node)                               | `CMD#` → `status, ackedAt, origin, reason?, reportedState`                                                        | `#status = pending AND seq = :seq`                                                            |
|                                                 | `LATEST` control group (+ `rules`) from `reportedState`                                                           | `controlTsMs < :ackTs`                                                                        |
| CommandAck (gateway)                            | `CMD#` → `status=rejected, reason, origin=gateway`                                                                | same as above; LATEST untouched                                                               |
| GatewayStatus (local: authoritative)            | `GW#<gatewayId>/STATUS` online group (`online`, `since` on transition) + detail group (`fw`, `buffered`, `nodes`) | `onlineTsMs < :ts` / `detailTsMs < :ts` (Last Will has no `ts`: ingest time)                  |
| GatewayStatus (AWS)                             | detail group only — a gateway cannot declare itself online                                                        | `detailTsMs < :ts`                                                                            |
| Presence event (AWS `$aws/events/presence/+/+`) | `GW#<gatewayId>/STATUS` online group; `DUPLICATE_CLIENTID` disconnects ignored                                    | `onlineTsMs < :ts`                                                                            |
| any transition                                  | `GW#<gatewayId>/EV#<iso(ts)>`                                                                                     | `attribute_not_exists(sk)`; written only when `online` changed                                |

The guards are what make offline recovery safe: a backfilled reading is stored as its own
`TS#` history item with its **original** timestamp and can never replace newer `LATEST`
data; out-of-order QoS 1 deliveries can't regress the dashboard either. A live reading and
the same reading later re-sent in a backfill batch collide on the same `TS#` key and are
stored once.

## 7. Command flow (cloud → node)

```
SPA ──POST /v1/nodes/{nodeId}/commands {command, ttlS?}──► API Gateway (Cognito authorizer)
  Lambda sendCommand:
   1. verify JWT (aws-jwt-verify, token_use=access, client_id, scope; per-environment
      issuer + JWKS, ADR-0008); sub := token.sub
   2. ownership: GetItem USER#sub/NODE#nodeId — missing → 404 (BOLA)
   3. CommandRequest.parse (zod allowlist, strict, bounded)
   4. capability check vs LATEST.caps (output/channel exist, rule thresholds in kind range)
      → 422 (skipped for startPairing: a new node has no caps yet)
   5. seq := UpdateItem META ADD cmdSeq 1 (atomic); cmdId := UUIDv7;
      expiresAt := now + commandTtlS(command, ttlS)   (startPairing: ≥ windowS + 30 s)
   6. PutItem CMD#cmdId {status: pending, params: redactCommandParams(command)} (attribute_not_exists)
   7. IoT publish QoS 1 → autobrew/v1/gw/{META.gatewayId}/node/{nodeId}/cmd   ← only this node's topic
   8. 202 CommandStatus{pending}   (never echoes a passkey)
Gateway: Command.parse → topic nodeId == body nodeId → checkCommandFreshness →
         gateway-executed (isGatewayCommand: startPairing) → pairing window, see
         firmware/protocol/README.md §9 → ack origin=gateway (applied | pairing_failed |
         node_unreachable | busy | expired)
         node command → look up the BLE connection whose BONDED identity maps to nodeId →
         ab_cmd_encode(target_uid, ttl_ms = expiresAt − now) → GATT write → else ack
         origin=gateway (node_unreachable | expired | invalid)
Node:    see firmware/protocol/README.md §5 (decode → target → replay → caps → mode →
         persist seq → apply → re-evaluate alert rules → ack with reported state)
Gateway: ack frame → CommandAck JSON → .../cmd/ack
Ingest:  CMD# pending → applied|rejected (+ reportedState), LATEST control group. A gateway
         ack claiming `applied` for a node command (not isGatewayCommand) → DLQ.
SPA:     polls GET /v1/nodes/{nodeId}/commands/{cmdId}; shows the DEVICE-REPORTED state, or
         "timeout" once expiresAt + COMMAND_ACK_GRACE_MS (5 s) passes without an ack.
         Never optimistic.
```

### Pairing from the web app (ADR-0006 rev. 2)

Claim (`POST /nodes/claim` with nodeId + claim code) → `startPairing {passkey, windowS}`
via the command endpoint → owner power-cycles the node (opens its 120 s boot window) →
gateway bonds using the label passkey → gateway ack `applied` → node `state` arrives and
the dashboard shows it online. The passkey exists only in the MQTT command and gateway RAM.

### Read-side mapping

`shared/src/api/views.ts` maps stored items to DTOs (`nodeSummaryFromItems`,
`nodeDetailFromItems`, `historyPointFromItem`, `commandStatusFromItem`,
`deriveConnectivity`), and `applyLatestPatch` reproduces the LATEST conditional update in
memory. The API Lambdas, the local API server and the device simulator's mock API all use
them, so they render identical responses.

## 7a. Device simulator (`tools/simulator`, `@autobrew/simulator`)

The web, local-stack and integration tests run on simulated device traffic (written
before the hardware was ready, and still used so tests don't need boards): virtual gateways and nodes (same rule semantics as firmware), a command
responder (acks, rejections, silence), and a scenario library of normal fermentations and
fault conditions (sensor disconnect, gateway outage + backfill, spoofed messages, …). It
emits an ordered stream of `{at, topic, payload}` events that pass the `shared/` schemas
(or deliberately fail them, labelled with the expected rejection reason). Transports:
the MQTT sim-gateway in `cloud/local/` and an API-shaped mock backend for MSW
in `web/`. See `tools/simulator/README.md`.

Isolation guarantees ("a command to one node never changes another"): the API publishes
only to the path node's topic; the gateway routes only to the bonded connection for that
`nodeId`; the frame carries `target_uid` and the node rejects a mismatch.

## 8. Offline data recovery

1. While MQTT is down the gateway keeps receiving BLE telemetry and appends records
   `{nodeId, ts, rxTs, reading}` to a flash ring buffer (≥ 5 min for 2 nodes; target
   ≥ 24 h). On overflow the oldest record is dropped and a counter incremented.
2. On reconnect it publishes live telemetry immediately (so `LATEST` is current) and drains
   the buffer oldest-first to `.../backfill` in batches of ≤ 50 readings per node with a
   stable `batchId`, rate-limited, deleting records only after PUBACK. `dropped` reports
   losses honestly.
3. Ingest writes each reading as `TS#<original ts>` with `src=backfill`; `LATEST` is
   untouched. History queries return both sources; the chart marks backfilled points.

Demo (513 rubric): disconnect gateway Wi-Fi 5+ minutes → reconnect → backfill items with
original timestamps appear in DynamoDB and in the node history chart.

### Backend layout (hexagonal)

`cloud/lambdas/core/` holds SDK-free logic: `router.ts` (route match from the shared
route table → auth → path/query/body validation → ownership check → handler),
`handlers.ts` (one per operationId), `commands.ts` (command path above), `ingest.ts`,
`claim-code.ts`, `cursor.ts` (HMAC-signed history cursors), `rate-limits.ts` (ADR-0012).
Adapters: `adapters/aws/` (DynamoDB for AWS and DynamoDB Local, IoT Data publish, Cognito
verifier, Powertools logger), `adapters/local/` (MQTT publish as `svc.api`, generic JWKS
verifier for cognito-local), `adapters/memory/` (unit tests). Entry points:
`handlers/api.ts` (one Lambda per operation, `AUTOBREW_OPERATION`), `handlers/ingest.ts`
(uplink + presence rules); locally `cloud/local/api-server/` serves the same router on
`https://localhost:8443/v1`. CDK: `cloud/infra/` (Data, Auth, Iot, Api, Web, Assistant
stacks; API resources generated from the shared route table; cdk-nag AwsSolutions).

## 9. REST API

Specified in [`api/openapi.yaml`](api/openapi.yaml) (generated). Base path `/v1`, HTTPS
only, Cognito access token as Bearer. Every node-scoped route performs the ownership check
of §7 step 2 and returns 404 for nodes the caller doesn't own. Uniform error body
`{error: {code, message, requestId, details?}}`.

| Method & path                            | Purpose                                                          |
| ---------------------------------------- | ---------------------------------------------------------------- |
| `GET /health`                            | liveness (no auth)                                               |
| `GET /nodes`                             | my nodes + latest + control state                                |
| `POST /nodes/claim`                      | claim with nodeId + claim code                                   |
| `GET /nodes/{nodeId}` / `DELETE`         | detail / release                                                 |
| `GET /nodes/{nodeId}/history`            | paginated readings (≤ 31 days, ≤ 1000/page)                      |
| `GET`/`PATCH /nodes/{nodeId}/settings`   | cloud-side names/labels                                          |
| `POST /nodes/{nodeId}/commands`          | send command (202), incl. `startPairing` (pair from the web app) |
| `GET /nodes/{nodeId}/commands[/{cmdId}]` | recent / one command's device-reported result                    |
| `POST /assistant/chat`                   | read-only AI assistant (ADR-0005)                                |

## 10. AI assistant data path (ADR-0005)

`POST /assistant/chat` → JWT + ownership of requested nodes → retrieve each owned node's
`LATEST` + last 24 h of history (bounded) → build a prompt where device data sits in a
fenced, explicitly untrusted JSON block → OpenAI-compatible provider adapter (base URL +
model ID from config, key from Secrets Manager) → response validated (`AssistantResponse`)
→ rendered as escaped text. The assistant has no tools and no write path.

Configuration (updated 2026-11-30): the provider is set with the CDK context values
`llmBaseUrl` and `llmModelId` (non-secret, `cloud/cdk.json` or `-c` on the command line);
the API key is the `LlmApiKey` secret in Secrets Manager (stack `AutoBrewAssistant`). The
daily cap counts questions (100 per user per day), not tokens. Step by step setup, the
safety controls and the eval results are in [`assistant.md`](assistant.md).
