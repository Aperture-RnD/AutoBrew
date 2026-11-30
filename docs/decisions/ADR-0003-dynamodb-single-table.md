# ADR-0003: DynamoDB single-table design

- **Status:** Accepted (2026-10-22)

## Context
Access patterns: ownership check on every request (BOLA), list a user's nodes with their
latest status, a node's latest status, a node's history over a time range (including
backfilled readings), command records with ack state, and gateway→node binding checks at
ingest. Requirements: each record identifies its node; recovered readings are stored as
individual historical records distinct from latest status.

## Decision
One table, generic keys `pk`/`sk`, on-demand capacity, KMS CMK encryption, PITR, TTL on
`ttl`, deletion protection.

| pk | sk | Purpose | Access |
|---|---|---|---|
| `NODE#<nodeId>` | `META` | binding (`gatewayId`), `claimCodeHash`, `ownerSub`, `cmdSeq` | GetItem (ingest, claim, command) |
| `NODE#<nodeId>` | `LATEST` | current status | GetItem / BatchGet (dashboard) |
| `NODE#<nodeId>` | `TS#<iso8601 ms>` | history (`src=live\|backfill`) | Query `BETWEEN TS#from AND TS#to` |
| `NODE#<nodeId>` | `CMD#<cmdId>` | command + ack | GetItem; Query `begins_with CMD#` |
| `USER#<sub>` | `NODE#<nodeId>` | ownership + owner settings | GetItem (BOLA check); Query (list) |

GSI1 (sparse, only on META): `gsi1pk = GW#<gatewayId>`, `gsi1sk = NODE#<nodeId>`.

- ISO timestamps are fixed-width (`YYYY-MM-DDTHH:mm:ss.sssZ`, years 2024–2099 enforced) so
  lexicographic order equals time order. Same-ms collisions are rejected within a batch; a
  live reading and its backfilled duplicate share a key and are stored once.
- `LATEST` has three timestamp-guarded attribute groups (readings, control, device state)
  updated with conditional expressions; backfill never writes `LATEST`.
- Key builders and the pure message→item mapping live in `shared/src/storage.ts` so the AWS
  ingest Lambda and the local rule-bridge write identical items.
- TTL: history 400 days from reading time; commands 30 days.

## Alternatives considered
- Table per entity: more IAM/infra surface, no transactional claim across items without
  extra work, more round trips for the dashboard.
- Timestream for history: good for time series but another service/IAM boundary and cost;
  not required at this scale. Revisit if history queries become analytical.
- IoT Rule DynamoDBv2 action writing directly: cannot express "only if newer" conditions
  or the gateway-binding check, so a Lambda ingest is used instead.

## Consequences
- Ownership checks are O(1) GetItems; list is one Query + one BatchGet (≤ 50 nodes).
- Hot partition risk is negligible (one node writes ≤ 1 item / 5 s).
- Schema evolution happens in `shared/` item schemas; items carry no `v` field because the
  mapping is versioned with the code.
