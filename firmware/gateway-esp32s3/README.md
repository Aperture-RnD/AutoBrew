# AutoBrew gateway — ESP32-S3 (ESP-IDF v5.5)

Bridges up to two bonded nRF52840 nodes (BLE, LESC level 4) to AWS IoT Core or the local
Mosquitto (MQTT 5 over mutual TLS), routes cloud commands to exactly the node they name,
and buffers readings in flash while the cloud is unreachable.

Board: **ESP32-S3-DevKitC-1-N16R8** (16 MB quad flash, 8 MB octal PSRAM). GPIO35–37 belong
to the octal PSRAM and must never be used. GPIO0 (BOOT button) held for 3 s after reset
clears the stored Wi-Fi network (`CONFIG_AB_REPROVISION_GPIO`).

## Layout

| Path                         | What                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `main/`                      | boot sequence (`app_main.c`), encrypted NVS + config loader (`gw_config.c`), core task (`gw_app.c`) |
| `components/router/`         | **command routing** + BLE frame ↔ JSON translation (pure C, host-tested)                            |
| `components/ble_central/`    | NimBLE central: LESC level 4, bond map, discovery, pairing windows                                  |
| `components/mqtt_link/`      | esp-mqtt MQTT 5, mTLS, pinned CA, LWT, backoff + jitter, pre-send checks                            |
| `components/offline_store/`  | flash ring buffer (`ostore.c`) + backfill planner (`backfill.c`) (pure C) + partition backend       |
| `components/timekeeping/`    | monotonic/UTC core (pure C) + SNTP and boot ID                                                      |
| `components/provisioning/`   | Wi-Fi provisioning over BLE (security2 / SRP6a), STA reconnects                                     |
| `components/ab_core/`        | strict bounded JSON, IDs/topics, backoff, CRC, UUID (pure C)                                        |
| `tools/provision_gateway.py` | builds the encrypted NVS images from git-ignored `secrets/`                                         |
| `test/host/`                 | Unity host tests (`node test/host/run.mjs`)                                                         |

The BLE contract is `firmware/protocol/` (read-only here); the MQTT contract is `shared/`.

## Command routing (how a command reaches exactly one node)

1. **Broker / IoT policy**: the gateway can only subscribe to `autobrew/v1/gw/<own id>/node/+/cmd`.
2. **`rt_handle_command()`** (`components/router/router.c`), in order: size ≤ 1 KiB → topic is
   exactly our own `.../node/<nodeId>/cmd` → strict JSON (no duplicate keys, ASCII only) →
   `cmdId`/`seq` present (else drop: unaddressable) → clock synced (else drop) → envelope
   schema, body `nodeId` == topic `nodeId`, TTL 5–300 s → per-type allowlist of fields and
   ranges → freshness (2 s skew) → `startPairing` is executed by the gateway, **never sent on
   air** → the UID is re-derived from the topic `nodeId` and the link is looked up **by
   verified UID** (never by a slot number from the network) → not connected =
   `node_unreachable` (never re-routed) → encoded with `target_uid` = that UID and the
   remaining TTL.
3. **`bc_write_command()`** re-checks under the BLE lock that the slot is still READY with that
   exact UID, then writes with response.
   If the node answers ATT error 0x11 (its 4-entry command queue is full), `rt_write_result()`
   schedules a retry of the same command: up to 4 retries at 100, 200, 400 and 800 ms plus
   random jitter of up to half that, never past `expiresAt`. Before each retry the frame's TTL
   is cut to the remaining lifetime (`rt_refresh_frame()`) and the link is looked up again by
   verified UID. Any other write error, or running out of retries, acks `node_unreachable`
   (or `expired`).
4. **The node** rejects any frame whose `target_uid` is not its own (`wrong_target`).

A link is READY only after LESC level-4 encryption with a 16-byte key, the peer identity
address matching the bond map entry created for that UID inside a pairing window, MTU ≥ 123,
full GATT discovery + CCCD subscription, and a Capabilities frame whose `node_uid` matches.
Uplink frames whose `node_uid` differs from the link's verified UID are dropped.

## Build

In an ESP-IDF v5.5 shell (EIM: run `C:\Espressif\tools\Microsoft.v5.5.6.PowerShell_profile.ps1`):

```
cd firmware/gateway-esp32s3
idf.py set-target esp32s3     # once; generates the git-ignored sdkconfig from sdkconfig.defaults
idf.py build                  # project components compile with -Wall -Wextra -Werror
```

Host unit tests (router isolation, ring-buffer wraparound/ordering/recovery, backfill
batching/poison quarantine, JSON, timekeeping) use Unity from `$IDF_PATH` and the host gcc:

```
node firmware/gateway-esp32s3/test/host/run.mjs      # CC=gcc by default (MSYS2 UCRT64 on Windows)
```

The pure-C design replaces IDF's `linux` target, which is not supported on Windows.

## Partition table and offline buffer sizing

| Name              | Offset             | Size       | Purpose                                                                         |
| ----------------- | ------------------ | ---------- | ------------------------------------------------------------------------------- |
| (bootloader)      | 0x0                | < 0x10000  | room for a Secure Boot v2 bootloader                                            |
| partition table   | 0x10000            | 0x1000     | `CONFIG_PARTITION_TABLE_OFFSET=0x10000`                                         |
| `nvs`             | 0x11000            | 64 KiB     | encrypted runtime NVS: Wi-Fi creds, NimBLE bonds, bond map, boot ID, store tail |
| `otadata`         | 0x21000            | 8 KiB      | OTA slot selection (rollback enabled)                                           |
| `phy_init`        | 0x23000            | 4 KiB      | RF calibration                                                                  |
| `nvs_keys`        | 0x24000            | 4 KiB      | NVS XTS-AES keys (flag `encrypted`)                                             |
| `gw_cfg`          | 0x25000            | 24 KiB     | encrypted provisioning image (read-only at runtime)                             |
| `ota_0` / `ota_1` | 0x30000 / 0x330000 | 3 MiB each | app (current build ≈ 1.2 MiB, 60 % free)                                        |
| `coredump`        | 0x630000           | 64 KiB     | ELF core dump                                                                   |
| `offline_store`   | 0x640000           | 8 MiB      | raw ring buffer, subtype 0x40                                                   |

Offline buffer math: 8 MiB / 4 KiB = 2048 sectors × 32 records (128 B each) = 65 536 slots,
65 504 usable (one sector is erased ahead). One record = one telemetry reading of one node
(header 24 B: seq, receive time, boot ID, flags, CRC-32; frame ≤ 104 B).

| Telemetry rate         | 2 nodes, readings/day | Buffer covers                |
| ---------------------- | --------------------- | ---------------------------- |
| 10 s (node default)    | 17 280                | **3.8 days**                 |
| 5 s (protocol minimum) | 34 560                | **1.9 days** (≥ 24 h target) |
| 60 s                   | 2 880                 | 22 days                      |

Wear: each sector is erased once per pass; at the 5 s worst case that is once every ~45 h,
i.e. ~200 years to 100 000 cycles. On overflow the oldest sector (32 readings) is dropped and
counted; the count is reported in the next backfill batch's `dropped` field.

## Provisioning (credentials never compiled in)

Everything secret lives in encrypted NVS, written from git-ignored files:

1. Dev certificates for the local broker (CN must equal the gateway ID; include the LAN IP the
   board dials so the broker cert matches):
   `npm run devca -- --gateway gw-<id> --lan-ip <your PC's LAN IP>` then
   `docker compose restart mosquitto`. Allow TCP 8883 in the Windows firewall.
2. Build the NVS images (IDF shell, repo root):
   ```
   python firmware/gateway-esp32s3/tools/provision_gateway.py --gateway-id gw-<id> --endpoint mqtts://<LAN IP>:8883
   ```
   Defaults read `secrets/devca/gateways/<id>/{client.crt,client.key,ca.crt}`; output goes to
   `secrets/gateway-nvs/<id>/` (`nvs_keys.bin`, `gw_cfg.bin`, `wifi-prov-pop.txt`). The script
   prints paths and sizes only, never contents, and refuses to write anywhere in the repo
   outside `secrets/`. For AWS IoT Core pass `--cert/--key/--ca` (Thing cert, key, Amazon Root
   CA 1) and `--endpoint-file` (a file holding `mqtts://<prefix>-ats.iot.<region>.amazonaws.com:8883`).
3. The local stack must know the gateway and its nodes: `NODE#<nodeId>/META.gatewayId` must
   equal this gateway ID (ingest drops readings from unbound nodes). Real nodes have IDs
   `n-<FICR UID>`, not the seeded simulator IDs.

## Flashing (replace COMx; Device Manager → Ports shows it, use the USB-UART "COM" port)

```
idf.py -p COMx flash                       # bootloader, partition table, app, otadata
python -m esptool --chip esp32s3 -p COMx write_flash 0x24000 secrets/gateway-nvs/<id>/nvs_keys.bin 0x25000 secrets/gateway-nvs/<id>/gw_cfg.bin
idf.py -p COMx monitor                     # Ctrl+] to exit
```

Re-running the provisioning script reuses `nvs_keys.bin` so Wi-Fi credentials and bonds
survive. With `--rotate-keys`, also run `python -m esptool -p COMx erase_region 0x11000 0x10000`
(the firmware also reformats an unreadable runtime NVS on its own). A gateway without
provisioning data halts with a log message and never touches the network.

## Wi-Fi provisioning over BLE

On first boot (or after holding BOOT for 3 s) the gateway advertises `PROV_<last 6 chars of id>`.
Use Espressif's **ESP BLE Provisioning** app (Android/iOS): _Provision device_ → _I don't have a
QR code_ → select `PROV_…` → proof of possession = contents of
`secrets/gateway-nvs/<id>/wifi-prov-pop.txt` (username `wifiprov`, security 2) → pick the
network and enter its password. The gateway stores the network in encrypted NVS, releases the
BLE stack and starts the node central. No SSID or password exists in the source or sdkconfig.

## Pairing a node

From the web app: claim the node, then _Pair_ with the node's 6-digit passkey (from `autobrew label` on its USB console)
(`startPairing`, 30–240 s window), and power-cycle the node during the window (an unbonded node
is pairable for 120 s after boot; 3 failed attempts lock it until reset). The gateway scans for
the node's PAIRABLE advertisement, pairs with LESC passkey entry, records identity → UID in the
bond map, and acks `applied`, `pairing_failed`, `node_unreachable` or `busy`. The passkey stays
in RAM only for the window and is wiped. Re-pairing a bonded node that is not connected
deletes its old bond first.

## Runtime behaviour

- **Uplink**: telemetry is published live (QoS 1) when MQTT is up and the clock is synced;
  otherwise it is stored. Live readings not yet PUBACKed when the link drops (or the outbox
  expires them) are moved to flash, so no reading is lost; duplicates are harmless (ingest
  writes `TS#` items conditionally).
- **Backfill** after reconnect: windows of ≤ 4 per-node batches × ≤ 50 readings, oldest first,
  stable `batchId` on retry, one window in flight, `CONFIG_AB_BACKFILL_INTERVAL_MS` (500 ms)
  between windows and paused while the outbox holds > 64 KiB. Records are deleted only after
  every batch of the window is PUBACKed. A window rejected 3 times (MQTT 5 reason ≥ 0x80) is
  quarantined and counted in `dropped`.
- **Time**: SNTP (`CONFIG_AB_SNTP_SERVER`). Before the first sync, readings are stored with
  monotonic time + a persisted boot ID and converted on sync; readings from an earlier boot
  that never synced are reported as dropped (no fabricated timestamps).
- **Status / Last Will**: retained `{online:true, ts, fw, buffered, nodes}` on connect, on node
  changes and every 5 min; Last Will `{v:1, gatewayId, online:false}` retained.
- **Reconnects**: Wi-Fi, MQTT and BLE use exponential backoff with equal jitter (1 s → 60 s).
- **Watchdogs**: task WDT (15 s, panic + reboot) on the core task; interrupt WDT on.

## Hardening

Defaults (development):

- NVS is encrypted with XTS keys from `nvs_keys`, but without flash encryption that key
  partition is readable by anyone with the board → **defense in depth only** until release.
- TLS 1.2, mutual X.509, pinned CA only (no certificate bundle, no global store), hostname/IP
  verified. LE Secure Connections only (legacy pairing compiled out), MITM required.
- Secrets are never logged: credentials, endpoint, passkey and PoP do not appear in any log.
- Stack protector (strong), project code `-Werror`, no heap allocation in project code (the
  ESP-IDF libraries allocate internally).

Release (`sdkconfig.release.defaults`, **irreversible eFuses — use a spare board first**):

1. `espsecure.py generate_signing_key --version 2 --scheme rsa3072 secrets/gateway-signing/secure_boot_signing_key.pem` (git-ignored; back it up offline — losing it bricks OTA).
2. Build with the overlay (command in the file), then flash the bootloader and app once over
   USB; first boot burns the Secure Boot v2 digest and generates the flash-encryption key in
   eFuse, encrypts flash in place, and enables secure download mode.
3. Flash the NVS images in the same session, **before** that first boot: the bootloader then
   encrypts `nvs_keys` (flag `encrypted`) in place together with the app. In release mode
   plaintext flashing is impossible afterwards, so provisioning must come first.
4. Later: move the TLS client key into the DS peripheral (requires an RSA device key) and use
   HMAC-based NVS key protection.

## Status

- Host tests (Unity, `npm run test:gateway`) pass and `idf.py build` builds with no warnings.
- Verified on hardware at the milestone (Nov 20): Wi-Fi provisioning over BLE, the bonded BLE
  link to a node, MQTT 5 with mutual TLS to AWS IoT Core, telemetry stored in DynamoDB, and
  mode and LED commands from the web app reaching the node.
- The second node and the 5-minute offline recovery test on hardware are covered in the
  main `Readme.md` (sections 2.2 and 2.13).
