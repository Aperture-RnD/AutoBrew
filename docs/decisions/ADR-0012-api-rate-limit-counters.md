# ADR-0012: Per-user and per-node API rate limits in the single table

- **Status:** Proposed (2026-10-28, phase 2D-1) — team review pending
- **Relates to:** ADR-0003 (single table), ADR-0006 rev. 2 (pairing), shared route table

## Context
The route table requires two limits that API Gateway usage plans and WAF cannot express,
because they are keyed by an authenticated user or by a node rather than by API key or IP:
claim attempts (5 / 15 min **per user**, so claim codes can't be guessed through many
accounts' worth of attempts from one session) and `startPairing` (5 / 15 min **per node**,
so a compromised session can't keep a pairing window open or brute-force the node's
static passkey). They must hold across all Lambda instances and the local API server.

## Decision
- Fixed-window counters in the existing table, owned by the API (not part of the
  device/shared contract): `pk = RL#<bucket>#<id>`, `sk = W#<windowStartMs>`, attributes
  `count` and `ttl` (window end + 1 day). `bucket` ∈ {`claim`, `pair`}; `id` is the token
  `sub` or the validated node ID (neither can contain `#`).
- One atomic `UpdateItem ADD count :1` with `attribute_not_exists(count) OR count < :limit`;
  a failed condition answers 429 `rate_limited` with `Retry-After` = seconds to window end.
- Claim attempts are counted **before** the claim code is checked, so failures count.
- Coarse limits stay at the edge: usage-plan throttling per stage, WAF rate rule per IP.

## Alternatives
- In-memory counters per Lambda instance: trivially bypassed by concurrency.
- A separate table or ElastiCache: more IAM/infra surface and cost for two small counters.
- Sliding-window log: more writes; a fixed window's worst case (2× limit across a window
  boundary) is acceptable for these limits.

## Consequences
- One extra write per claim attempt / pairing command; TTL removes old windows.
- The API Lambdas that enforce limits need `dynamodb:UpdateItem` on the table (already
  scoped to the one table; DynamoDB IAM cannot restrict by key prefix without
  `dynamodb:LeadingKeys`, which would not fit these mixed keys).
