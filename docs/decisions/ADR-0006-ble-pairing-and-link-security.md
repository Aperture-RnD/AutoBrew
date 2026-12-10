# ADR-0006: BLE pairing and link security

- **Status:** Accepted, revision 2 (2026-10-27). Revision 1 (2026-10-22, Proposed)
  required a physical button on the node; revision 2 makes the button optional and lets
  the owner start pairing from the web app.

## Context
Our security rules require LESC-bonded, encrypted **and authenticated** GATT. "Authenticated"
(Bluetooth security level 4) needs MITM-protected pairing, which requires an I/O
capability on at least one side. Headless devices default to *Just Works*, which encrypts
but is not authenticated (level 2/3), leaving a MITM window during pairing.

Revision 1 opened the node's pairing window with a button press. Team decision
(2026-10-27): nodes may have **no physical button**, so pairing must be startable from the
web app. Constraint: an unbonded node cannot receive an authenticated GATT command (no
keys exist yet), so "the cloud tells the node to start pairing" can only reach nodes that
are already bonded — the first pairing must be opened locally on the node.

## Decision
- **LE Secure Connections only** (P-256 ECDH); legacy pairing disabled on both sides.
  All AutoBrew characteristics and CCCDs require level 4 (`*_LESC` permissions in Zephyr,
  `ENC | AUTHEN` flags in NimBLE).
- **Passkey entry with a per-device static random 6-digit passkey**, generated at
  manufacturing, stored in the node's protected storage, and printed on the node label
  **next to the claim code**. Node IO capability `DisplayOnly` (it "displays" the printed
  passkey); gateway `KeyboardOnly`.
- **Node pairing windows** (the only times a node is pairable; `AB_PAIRING_*` in
  `autobrew_protocol.h`):
  1. **Boot window (button-less path):** an **unbonded** node opens a 120 s window after
     every power-on/reset. Plugging the node in is the physical act that replaces the
     button.
  2. **Optional button:** nodes that have one may open the same window on a long press
     (also the path to re-pair an already bonded node, together with a local bond reset).
  While a window is open the node advertises manufacturer data
  `{company 0xFFFF (testing ID), adv_ver 1, flags.PAIRABLE, node_uid u64}`. The window
  closes after the first successful bond or after **3 failed attempts** (then pairing is
  locked until the next boot), which defeats online guessing and the known bit-by-bit
  attack on a reused static passkey (it needs ~20 failed attempts).
- **Gateway pairing window, opened from the web app** — new command `startPairing`
  (`shared/src/device/command.ts`):
  1. Owner (Cognito JWT) → `POST /v1/nodes/{nodeId}/commands`
     `{command: {type: "startPairing", passkey, windowS}}` (30–240 s). The API checks
     ownership (the node must already be **claimed** with its claim code), needs no
     reported capabilities, extends the TTL to `windowS + 30 s` (`commandTtlS`), stores
     the command with the passkey **removed** (`redactCommandParams`), and publishes it to
     the node's `cmd` topic of its **bound** gateway only.
  2. The gateway validates it and opens its own window: it scans for an advertisement
     with this node's UID and the PAIRABLE flag, pairs with LESC passkey entry using the
     received passkey, bonds, adds the identity to its allow list, then reads Caps/State
     (which produces a `state` message). `startPairing` is **gateway-executed: never sent
     on air** (`ab_cmd_decode` rejects code 7 as `unsupported`).
  3. The gateway acks with `origin: "gateway"`: `applied` (bonded, or already bonded to
     this gateway — idempotent), or `rejected` with `pairing_failed` (wrong passkey /
     SMP failure), `node_unreachable` (no pairable advertisement during the window),
     `busy` (another pairing in progress) or `expired`.
  4. The web app tells the owner to power-cycle the node during the window and shows the
     **device-reported** result (ack, then the node's `state`).
- **Passkey handling:** held only in the MQTT command (mTLS) and in gateway RAM for the
  window, then wiped; never persisted (the resulting bond keys are what is stored, in
  encrypted NVS); never logged by the API, IoT Rule/ingest, gateway, or simulator; never
  stored in `CMD#` items nor returned by the API (`RedactedCommandParams`). AWS IoT Core
  logging must not log payloads of `.../cmd`. The cloud does not store the passkey at all
  (the owner reads it from the label), so a database leak cannot reveal it.
- After bonding the node adds the gateway to its filter accept list and accepts no new
  pairings outside a window. Gateway: allow list of bonded node addresses (identity
  resolved via IRK); it connects to nothing else.

## Alternatives considered
- **Just Works + accept list (TOFU):** no passkey to handle, but unauthenticated: an
  attacker in range during the window could MITM. Rejected — violates our zero-trust rule.
- **Node always pairable while unbonded:** simplest UX, but an unbonded node on a shelf
  would accept attempts indefinitely; the boot window plus failure lockout bounds exposure.
- **Remote "open pairing" command to the node:** impossible for the first pairing (no
  keys yet); for re-pairing to another gateway it would let a compromised gateway invite
  a second bond. Deferred until a real use case exists.
- **OOB pairing (NFC)** / **numeric comparison:** need NFC or a display + input on both sides.

## Consequences
- Nodes need no button; the owner pairs from the web app by typing the label passkey and
  power-cycling the node. The button remains an optional path.
- The passkey is a secret that now crosses the cloud. Exposure is limited to an mTLS
  MQTT message and gateway RAM; it is redacted everywhere it could be persisted. Even a
  leaked passkey only helps an attacker who is in radio range during a boot window.
- A static passkey can still be recovered from a *sniffed* successful pairing; mitigated
  by one-time pairing inside a bounded window, after which the node accepts no new bonds.
- Re-pairing a bonded node to a new gateway requires the optional button / local bond
  reset (documented for phase 2F), plus a provisioning change of the node's gateway
  binding in `NODE#id/META`.
