# AutoBrew BLE protocol v1 (node ↔ gateway)

Normative specification of the link between an nRF52840 **node** (GATT server,
peripheral) and the ESP32-S3 **gateway** (GATT client, central). The C codec in
[`autobrew_protocol.h`](autobrew_protocol.h) implements it for both firmwares; host tests
live in [`test/test_protocol.c`](test/test_protocol.c). Encoding rationale:
[ADR-0002](../../docs/decisions/ADR-0002-on-air-encoding.md). Pairing model:
[ADR-0006](../../docs/decisions/ADR-0006-ble-pairing-and-link-security.md).

The gateway translates these binary frames to/from the JSON MQTT messages defined in
`shared/` (zod) — see [`docs/architecture.md`](../../docs/architecture.md).

## 1. Link security (all characteristics)

| Requirement | Zephyr (node) | NimBLE (gateway) |
|---|---|---|
| LE Secure Connections only, MITM-protected (security level 4) | `CONFIG_BT_SMP_SC_ONLY=y`; attribute perms `BT_GATT_PERM_READ_LESC` / `BT_GATT_PERM_WRITE_LESC` | `ble_hs_cfg.sm_sc = 1`, `sm_mitm = 1`, `sm_sc_only`; require `BLE_GATT_CHR_F_*_ENC \| *_AUTHEN` |
| Bonding; after bonding only bonded peers may connect | `CONFIG_BT_FILTER_ACCEPT_LIST=y`, advertise with filter accept list once bonded | Connect only to bonded node addresses on the allow list |
| CCCD writes (subscribing to notify) need the same level | CCC permissions `..._LESC` | — |
| Pairing only during a bounded pairing window (ADR-0006 rev. 2, §9) | unbonded: 120 s boot window; optional button; locks after 3 failures | `startPairing` from the web app supplies the node passkey for a 30–240 s window |

Any access below security level 4 fails with *Insufficient Authentication/Encryption*.
Never weaken this "temporarily" (CLAUDE.md §1.3).

## 2. GATT layout

Base UUID `52d9xxxx-85b6-4b0a-b224-d22007e9ff01`; `xxxx` selects the attribute.
`AB_UUID128_LE(xxxx)` gives the little-endian byte array used by both stacks.

| Attribute | UUID | Properties | Payload | Max len |
|---|---|---|---|---|
| AutoBrew service | `52d90001-…` | primary service | — | — |
| Capabilities | `52d90002-…` | read | caps frame | 64 |
| Telemetry | `52d90003-…` | notify | telemetry frame | 104 |
| State | `52d90004-…` | read, notify | state frame | 108 |
| Command | `52d90005-…` | write (with response) | command frame | 56 |
| Command ack | `52d90006-…` | notify | ack frame | 120 |

Write-without-response is **not** supported on Command (the ATT write response tells the
gateway the frame was accepted for processing; the ack notify tells it the result).

## 3. MTU math

- A notification payload is at most `ATT_MTU − 3` bytes. Default ATT_MTU 23 → only
  20 bytes: too small for any frame, so MTU exchange is mandatory.
- Largest frame = ack at 120 bytes → **`AB_ATT_MTU_MIN` = 123**.
- Both sides request **247** (`AB_ATT_MTU_PREFERRED`): 247-byte ATT PDU + 4-byte L2CAP
  header = 251 bytes = one LE Data Length Extension PDU (BLE 4.2+), so every frame is a
  single on-air packet. Zephyr: `CONFIG_BT_L2CAP_TX_MTU=247`, `CONFIG_BT_BUF_ACL_RX_SIZE=251`,
  `CONFIG_BT_BUF_ACL_TX_SIZE=251`, `CONFIG_BT_CTLR_DATA_LENGTH_MAX=251`. NimBLE:
  `CONFIG_BT_NIMBLE_ATT_PREFERRED_MTU=247`.
- If the negotiated MTU is `< 123`, the gateway logs and disconnects. Frames are never
  fragmented or truncated.
- For comparison, a full telemetry frame as JSON is roughly 600 bytes and as CBOR with
  short keys roughly 200 bytes (estimates; see ADR-0002).

## 4. Frame layouts

All integers little-endian. Every frame starts with a 4-byte header:

| Off | Size | Field | Value |
|---|---|---|---|
| 0 | 1 | `proto_ver` | `1` (`AB_PROTO_VERSION`) |
| 1 | 1 | `msg_type` | 1 telemetry, 2 state, 3 caps, 4 cmd, 5 ack |
| 2 | 1 | `flags` | `0` (reserved; receivers reject non-zero) |
| 3 | 1 | reserved | `0` |

Reserved bytes anywhere must be zero; receivers reject frames otherwise (keeps the format
extensible without ambiguity). Lengths must be **exact**.

### Sub-records

**Channel (8 B):** `ch u8 · kind u8 · unit u8 · status u8 (0 ok, 1 fault) · value i32`
— value in **ten-thousandths** of the kind's canonical unit (0.0001 resolution, ADR-0002
rev. 2; e.g. 1.0123 SG → 10123); `0` when faulted. |value| ≤ 2 000 000 000.
**Output (4 B):** `id u8 · kind u8 · state u8 (0 off, 1 on) · level u8 (0 = none, 1–100 %
brightness/volume)`. Kinds are indicators only (ADR-0007): 1 led, 8 buzzer, 10 rgb_led,
11 display; codes 2–7 and 9 are retired and rejected.
**Rule (16 B), alert rule (ADR-0007):** `output u8 · ch u8 · trigger u8 (0 above,
1 below, 2 outside) · enabled u8 · low i32 · high i32 · hysteresis i32 (1..10 000 000)` —
all in ten-thousandths. The threshold a trigger does not use must be 0; `outside`
requires `high − low > 2·hysteresis`. Evaluated by `ab_rule_eval()` (see §5a).
**Channel cap (4 B):** `ch u8 · kind u8 · unit u8 · 0`. **Output cap (4 B):** `id u8 · kind u8 · 0 · 0`.

### Telemetry (24 + 8·n_ch + 4·n_out ≤ 104)

| Off | Size | Field |
|---|---|---|
| 4 | 8 | `node_uid` (FICR DEVICEID) |
| 12 | 4 | `seq` (frame counter, wraps, resets on boot) |
| 16 | 2 | `sample_age_ms` (sampling → notify) |
| 18 | 2 | `faults` (bit flags, `AB_FAULT_BIT_*`) |
| 20 | 1 | `mode` (0 auto, 1 manual) |
| 21 | 1 | `n_channels` (1..8) |
| 22 | 1 | `n_outputs` (0..4) |
| 23 | 1 | reserved |
| 24 | … | channels, then outputs |

### State (28 + 4·n_out + 16·n_rules ≤ 108)

`node_uid u64 · cmd_seq u32 · faults u16 · report_interval_s u16 (5..3600) · mode u8 ·
n_outputs u8 · n_rules u8 · 0 · fw_major u8 · fw_minor u8 · fw_patch u8 · 0 ·`
outputs · rules.

### Capabilities (16 + 4·(n_ch + n_out) ≤ 64)

`node_uid u64 · n_channels u8 (1..8) · n_outputs u8 (0..4) · 0 u16 ·` channel caps · output caps.

### Command (40 + payload ≤ 56)

| Off | Size | Field |
|---|---|---|
| 4 | 8 | `target_uid` — node rejects with `wrong_target` if ≠ own UID |
| 12 | 16 | `cmd_id` (cloud UUID, RFC 9562 byte order) |
| 28 | 4 | `seq` (≥ 1, per-node strictly increasing) |
| 32 | 4 | `ttl_ms` (1..300 000; remaining lifetime when the gateway forwarded it) |
| 36 | 1 | `type` |
| 37 | 3 | reserved |
| 40 | … | payload (exact size per type) |

| Type | Code | Payload |
|---|---|---|
| setMode | 1 | `mode u8 · 0 · 0 u16` (4) |
| setOutput | 2 | `output u8 · state u8 · level u8 · 0` (4) |
| setRule | 3 | rule (16) |
| setReportInterval | 4 | `interval_s u16 · 0 u16` (4) |
| identify | 5 | `duration_s u8 (1..60) · 0 · 0 u16` (4) |
| requestState | 6 | none (0) |
| startPairing | 7 | **never on air** — gateway-executed (§9); a node rejects it as `unsupported` |

### Ack (40 + 4·n_out + 16·n_rules ≤ 120)

`node_uid u64 · cmd_id[16] · seq u32 · result u8 (0 applied, 1 rejected) · reason u8
(0 when applied, else AB_REASON_*) · faults u16 · mode u8 · n_outputs u8 · n_rules u8 · 0 ·`
outputs · rules. The ack **always** carries the node's resulting reported control state,
even on rejection, so the UI shows what the device is actually doing.

## 5. Node command processing order

Thoroughly ordered so that cheap structural checks run first and nothing is applied
unless every check passes:

1. **Link**: the write arrives only over an LESC-authenticated bonded link (stack enforces).
2. **Decode** `ab_cmd_decode()`: header, exact length, reserved bytes, known type, ranges,
   `ttl_ms > 0`. Failure → ack `rejected` with the returned reason (if `cmd_id` was readable).
3. **Target**: `target_uid == own UID`, else `wrong_target`. Defense in depth against a
   gateway routing bug — a command for node A can never act on node B.
4. **Replay** `ab_cmd_replay_check(last_seq, last_cmd_id, cmd)`:
   NEW → continue; DUPLICATE → re-send the previous ack without re-applying;
   STALE → `replay`.
5. **Capabilities**: output/channel exists; rule thresholds within the channel kind's
   range (`ab_channel_kind_info`); level only for level-capable outputs → else
   `unsupported` / `out_of_range`.
6. **Mode**: `setOutput` requires `manual` → else `wrong_mode`.
7. **Persist** `last_seq`/`last_cmd_id` (settings/NVS) **before** applying, so a reboot
   mid-apply can never let the same command run twice.
8. **Apply**: monitor-only (ADR-0007), so there are no actuator interlocks; the node
   applies the change and, in `auto`, re-evaluates its alert rules immediately. If an
   indicator driver fails, raise `output_fault` and report the actual state.
9. **Ack** via notify, then emit a fresh State notify if control state changed.

### 5a. Alert rules (auto mode)

Every sample, for each indicator: no rule → off; otherwise
`state = ab_rule_eval(rule, reading_of(rule.ch), state)` (identical to `evaluateRule()` in
`shared/src/device/rules.ts`; both are tested against the `RULE_VECTORS` table in
`test/test_protocol.c`):

| Condition | Next state |
|---|---|
| rule disabled | off |
| channel faulted or missing | **on** (fail-loud) |
| `above` v > high · `below` v < low · `outside` v < low or v > high | on |
| back inside by ≥ hysteresis (v ≤ high − h and/or v ≥ low + h) | off |
| otherwise (within the hysteresis margin) | unchanged |

In `manual`, indicators hold the state last set by `setOutput`.

`ttl_ms` is a relative deadline: the node has no wall clock. Commands are applied
immediately on receipt, so the node only rejects `ttl_ms == 0`; the gateway is responsible
for dropping commands whose absolute `expiresAt` has passed (it acks `expired` itself).

## 6. Sequence numbers and timestamps

- **Command `seq`**: assigned by the cloud per node (atomic counter in `NODE#id/META`),
  strictly increasing. The node persists the last accepted value and reports it as
  `cmd_seq` in State; the cloud resyncs `counter = max(counter, cmd_seq)` on every State.
- **Telemetry `seq`**: node frame counter for gap/duplicate detection only. Not security
  relevant (the BLE link itself is encrypted and authenticated, which prevents on-air replay).
- **Timestamps**: nodes have no wall clock. The gateway stamps `rxTs` (SNTP-synced UTC)
  on receipt and computes the reading time `ts = rxTs − sample_age_ms`. A gateway whose
  clock is not yet synced stores monotonic time + boot ID and corrects on sync; it never
  publishes unsynced timestamps (cloud schemas reject times before 2024-01-01).

## 7. Link loss

Node: if no gateway connection for `CONFIG_AUTOBREW_LINK_LOSS_TIMEOUT_S` (default 60 s)
while in `manual`, revert to `auto`, raise `link_loss_fallback`, and keep running local
alert rules (so a silenced alert can't stay silenced while nobody can see the dashboard).
Gateway: reconnect with exponential backoff + jitter; resubscribe; read Caps and State on
every (re)connect.

## 8. Versioning

Breaking on-air changes bump `AB_PROTO_VERSION` (byte 0 of every frame); receivers reject
frames with an unknown version. Code tables are append-only. The gateway reports the
node's protocol version as `proto` in the MQTT State message, so the cloud can flag
incompatible nodes explicitly. (v1 was amended in place on 2026-10-27 for ADR-0007 and
ADR-0002 rev. 2 because it had not been released.)

## 9. Pairing (ADR-0006 rev. 2)

**Node** — pairable only inside a window:

- *Boot window*: an unbonded node opens it for `AB_PAIRING_BOOT_WINDOW_S` (120 s) after
  every power-on/reset — the button-less path.
- *Optional button*: a long press opens the same window.
- During the window it advertises manufacturer data (`AB_ADV_MFG_LEN` = 12 B):
  `company u16 = AB_ADV_COMPANY_ID (0xFFFF, testing) · adv_ver u8 = 1 · flags u8
  (bit 0 = AB_ADV_FLAG_PAIRABLE) · node_uid u64`, and accepts LESC passkey entry with its
  label passkey (IO cap `DisplayOnly`). Outside a window the PAIRABLE flag is clear and
  pairing requests are rejected.
- The window closes on the first successful bond, or after `AB_PAIRING_MAX_FAILURES` (3)
  failed attempts; then pairing stays locked until the next boot.

**Gateway** — on an MQTT `startPairing {passkey, windowS}` for a node bound to it:

1. Validate (schema, topic/body node IDs, freshness). If already bonded to that node →
   ack `applied` (idempotent).
2. If another pairing is in progress → ack `rejected/busy`.
3. For `min(windowS, remaining TTL)`: scan for advertisements whose `node_uid` maps to the
   command's `nodeId` with PAIRABLE set; connect; pair with IO cap `KeyboardOnly`, entering
   the passkey; require LESC + MITM (level 4).
4. Success → store the bond (encrypted NVS), add to the allow list, read Caps/State
   (publishes `state`), ack `applied`. SMP failure → ack `rejected/pairing_failed`. No
   pairable advertisement in time → `rejected/node_unreachable`.
5. Wipe the passkey from RAM in every case. Never log it.
