# Phase 2G — ESP32-S3 gateway firmware (ESP-IDF)

**Status:** not started · **Prereq (user):** ESP-IDF (pinned v5.x LTS) installed via the
Espressif installer; local stack (2C) running with dev certs in `secrets/devca/`.

## Goal
A resilient, secure bridge: two bonded BLE nodes ↔ MQTT over mutual TLS, with per-node
command routing and offline buffering that never loses a reading.

## Must read
`CLAUDE.md` · `firmware/protocol/` · `docs/architecture.md` (topics, backfill) ·
`docs/local-dev.md` · `docs/security/threat-model.md`.

## Owned paths
`firmware/gateway-esp32s3/`

## Tasks
1. IDF project with components: `ble_central` (NimBLE), `mqtt_link` (esp-mqtt, mTLS),
   `offline_store`, `router`, `provisioning`, `timekeeping`. `sdkconfig.defaults` only —
   no secrets, no endpoints.
2. **BLE central**: scan + connect to allow-listed node IDs, LESC bonding, subscribe to
   telemetry/state/ack, reconnect with backoff; supports 2 concurrent nodes.
3. **Router**: cloud command on `.../node/{nodeId}/cmd` → validate (schema, expiry) →
   write only to the connection whose verified node ID matches; acks back to
   `.../cmd/ack`. Unit-tested isolation: a command for node A can never reach node B.
4. **MQTT**: mutual X.509 TLS 1.2+ with CA pinning; client cert/key + endpoint loaded from
   **encrypted NVS** (flashed from `secrets/` via a documented script), not compiled in;
   LWT; QoS 1; exponential backoff + jitter for Wi-Fi and MQTT.
5. **Offline store**: ring buffer on a dedicated flash partition (LittleFS or raw +
   wear-aware), each record = nodeId + original reading ts + gateway rx ts + payload;
   capacity ≥ 5 min for 2 nodes (target ≥ 24 h), oldest-drop with counter; on reconnect
   publish batches to `.../backfill` with rate limiting, delete only after PUBACK.
6. **Time**: SNTP; readings timestamped at receipt; if time not yet synced, store monotonic
   + boot ID and correct on sync.
7. **Provisioning**: Wi-Fi via `wifi_provisioning` over BLE, security2 (SRP6a); no
   hard-coded SSID/password.
8. Hardening: document Secure Boot v2 + flash encryption (release config), NVS
   encryption enabled, watchdogs, no secrets in logs.
9. Unity tests (host or target) for router isolation, offline store wraparound/ordering,
   backfill batching.

## Standards
SEI CERT C, ETSI EN 303 645, AWS IoT Lens, ESP-IDF security guidelines.

## Definition of done / Verification
- `idf.py build` with `-Werror`; unit tests pass.
- On hardware vs local Mosquitto: both nodes' telemetry on correct topics; command to node A
  changes only node A; pull Wi-Fi for 5+ min → reconnect → backfill rows appear with
  original timestamps; BLE node power-cycle → auto reconnect.
- `npm run scan:artifacts` clean on build output.

## Team decisions (2026-10-28)
- Use **MQTT 5** (esp-mqtt) so broker/IoT Core rejections arrive as reason codes instead of
  disconnects (a disconnect fires the Last Will and causes a false "offline").
- Enforce `MAX_WIRE_PAYLOAD_BYTES` and topic shape **before** publishing.
- Poison-batch handling: if the same backfill batch is rejected N times, quarantine it,
  add it to the `dropped` counter, and continue, so one bad batch can't block the backlog.
