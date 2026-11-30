# Phase 2C — Local development stack

**Status:** done 2026-10-28 (tasks 1–6 incl. 5/5b; see docs/local-dev.md) · **Prereq (user):** Docker Desktop with WSL2 backend installed.

## Goal
One command brings up an offline stand-in for AWS that preserves the security model
(mTLS, per-gateway topic ACLs, JWT auth), so backend, web, and gateway work can proceed
before deploying.

## Must read
`CLAUDE.md` §1, §4 · `docs/architecture.md` · `shared/` schemas · `secrets/README.md`.

## Owned paths
`docker-compose.yml` · `tools/devca/` · `cloud/local/` (except the API server, owned by 2D) ·
`docs/local-dev.md`.

## Tasks
1. `tools/devca/` (Node script driving `openssl`): create a dev root CA, Mosquitto server
   cert (SAN: localhost + LAN IP for the ESP32), per-gateway client certs (CN = gatewayId),
   and a localhost HTTPS cert for Vite/API. **Output only to `secrets/devca/`.** Idempotent;
   prints instructions for trusting the CA locally.
2. `docker-compose.yml` with pinned image digests: `amazon/dynamodb-local`,
   `eclipse-mosquitto` (TLS 1.2+ on 8883 only, `require_certificate true`,
   `use_identity_as_username true`, ACL file restricting each gateway CN to
   `autobrew/v1/gw/<CN>/#` — mirrors the IoT policy; plain 1883 disabled),
   `cognito-local` (or equivalent) with a seeded user pool + app client (no client secret,
   SRP). Health checks; named volumes; bind only to 127.0.0.1 except 8883 (LAN for ESP32).
3. `cloud/local/rule-bridge/`: subscribes as a privileged local service identity, validates
   messages with `shared/` schemas, and writes DynamoDB items using the **same mapping
   module** the AWS IoT Rule/ingest path uses (export it from `cloud/` core or `shared/`).
   Invalid messages go to a local DLQ log.
4. Table bootstrap + seed script (`npm run local:seed`): table + GSIs, a demo user, two
   demo nodes with claim codes, sample history.
5. `cloud/local/sim-gateway/`: an MQTT/mTLS **transport** for `@autobrew/simulator`
   (`tools/simulator/`, built in phase 2B.1). It plays a chosen scenario against the local
   broker as one or more gateways (each with its own client cert), and answers `cmd`
   messages through the simulator's command responder. Do not re-implement device
   behavior here. If the simulator isn't merged yet when you get here, build everything
   else first and report; the orchestrator will merge it and resume you.
5b. **Scenario integration tests** (`cloud/local/test/`): with the stack up, run simulator
   scenarios through broker → rule-bridge → DynamoDB Local and assert the stored result,
   e.g. `sensor-disconnect-reconnect` (fault status stored, recovery stored),
   `gateway-outage-backfill` (`TS#` rows with original timestamps, `LATEST` not regressed),
   `spoofed-messages` (rejected by ACL or rule-bridge validation; nothing stored; DLQ entry),
   `duplicate-and-out-of-order` (idempotent writes).
6. `docs/local-dev.md`: prerequisites, `npm run local:up/down/reset`, troubleshooting.

## Definition of done / Verification
- `npm run local:up` → all containers healthy.
- `mosquitto_pub` without a client cert is rejected; with gateway A's cert, publishing to
  gateway B's topics is denied.
- Simulator → rule-bridge → DynamoDB Local: `LATEST` and `TS#` items appear; backfill items
  keep original timestamps and don't overwrite newer `LATEST`.
- `secrets/devca/` populated; `git status` shows nothing from it; secret scan clean.
