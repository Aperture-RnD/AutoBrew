# ADR-0002: BLE on-air encoding — packed little-endian binary frames

- **Status:** Accepted (2026-10-22) · **Revision 2 accepted (2026-10-27)** — see below

## Revision 2 (2026-10-27): 0.0001 resolution
Team decision: measured values and rule thresholds use **0.0001** resolution instead of
0.001. The original text below is kept for history; where it says "milli-units" read
"ten-thousandths".

- Values travel as **int32 ten-thousandths** of the canonical unit (`AB_VALUE_SCALE` /
  `ON_AIR_VALUE_SCALE` = 10 000; C fields `value_e4`, `low_e4`, `high_e4`,
  `hysteresis_e4`). No performance cost: still one int32 per value, same frame sizes.
- JSON values carry at most 4 decimals (`isOnAirValue`, enforced by the zod `Channel` and
  `Rule` schemas), so every JSON value round-trips through the binary form exactly.
- Range check: every catalog bound must satisfy |bound| × 10⁴ < 2³¹ (2 147 483 648),
  i.e. |bound| ≤ 214 748.3647. We cap all values at **±200 000** (`VALUE_ABS_MAX`,
  `AB_VALUE_ABS_MAX_E4` = 2 000 000 000).

  | Kind | Range | × 10⁴ | Fits |
  |---|---|---|---|
  | temperature | −40 … 150 °C | −400 000 … 1 500 000 | yes |
  | humidity | 0 … 100 %RH | … 1 000 000 | yes |
  | pressure | 300 … 1200 hPa | … 12 000 000 | yes |
  | vessel_pressure | −100 … 600 kPa | … 6 000 000 | yes |
  | specific_gravity | 0.9500 … 1.2000 (4 decimals) | 9 500 … 12 000 | yes |
  | co2 | 0 … 100 000 ppm | … 1 000 000 000 | yes |
  | airlock_activity | 0 … 1000 /min | … 10 000 000 | yes |
  | ph | 0 … 14 | … 140 000 | yes |
  | light | 0 … 200 000 lx | … 2 000 000 000 | yes (just) |
  | voltage | 0 … 60 V | … 600 000 | yes |
  | generic | **±200 000** (was ±10⁶) | ±2 000 000 000 | yes after shrinking |

- Rule hysteresis: 0.0001 … 1000 (1 … 10 000 000 on air). Threshold arithmetic in C uses
  int64 so `high − low` and `high − h` cannot overflow.
- **MTU unchanged.** The rule record is still 16 bytes (ADR-0007 replaced
  `setpoint, hysteresis, min_on_s, min_off_s` with `low, high, hysteresis`), so frame
  maxima stay 104 / 108 / 64 / 56 / 120 bytes and `AB_ATT_MTU_MIN` stays 123.
- Wire v1 had not been released, so this is amended in place (no `v`/`AB_PROTO_VERSION`
  bump).

---

## Context
Nodes send telemetry, state, capabilities and command acks to the gateway over GATT; the
gateway writes commands to nodes. Frames must fit a single notification, be cheap to
produce on a Cortex-M4 without heap allocation, be strictly validated on both ends, and
stay sensor-agnostic. Candidates: JSON, CBOR (zcbor / tinycbor), and fixed binary layouts.

## Decision
Use **fixed, versioned, little-endian binary frames**, serialized **field by field** with
bounds-checked cursor helpers in the header-only codec `firmware/protocol/autobrew_protocol.h`
(never `memcpy` of packed structs). Every frame starts with a 4-byte header
(`proto_ver`, `msg_type`, `flags`, reserved). Measurements travel as `int32` milli-units of
the kind's canonical unit. Variable parts are bounded counts of fixed-size records.
The gateway converts frames to/from the JSON MQTT messages in `shared/`.

### MTU math
| Frame | Max bytes |
|---|---|
| Telemetry (8 channels × 8 B + 4 outputs × 4 B + 24) | 104 |
| State (4 outputs + 4 rules × 16 B + 28) | 108 |
| Capabilities | 64 |
| Command (setRule) | 56 |
| Ack (4 outputs + 4 rules + 40) | **120** |

Notification payload = ATT_MTU − 3, so the link needs ATT_MTU ≥ **123**. Default MTU (23 →
20 B) fits nothing, so MTU exchange is mandatory. Both sides request **247**: the ATT PDU
plus 4-byte L2CAP header = 251 B = one LE Data Length Extension PDU, i.e. every frame is a
single link-layer packet. Below 123 the gateway disconnects; no fragmentation.

For comparison: a full telemetry frame as JSON is roughly 600 B (needs long writes or
fragmentation); CBOR with short integer keys roughly 200 B.

## Alternatives considered
- **JSON on air:** human-readable but ~6× larger than the MTU allows in one packet, needs
  a parser with dynamic structure on the node, and is harder to bound.
- **CBOR:** compact and self-describing, but needs a codec library on both sides
  (zcbor code generation / tinycbor), variable-length encodings complicate "exact length"
  validation, and the self-description buys little because the gateway translates to JSON
  anyway.
- **Protocol Buffers (nanopb):** similar trade-offs to CBOR plus a code generator.

## Consequences
- Smallest frames, deterministic sizes (compile-time `_Static_assert`s), zero allocation,
  trivial exact-length validation: a good fit for SEI CERT C and fuzzing.
- Not self-describing: the header file is the schema. Code tables are append-only and are
  checked against the TS catalog by `shared/test/catalog-sync.test.ts`.
- Fixed milli-unit scale limits precision to 0.001 of the canonical unit (adequate for
  every brewing quantity; SG to 0.001) and magnitude to ±2.1 × 10⁶ units (catalog ranges
  are within ±10⁶).
- Adding fields requires a protocol version bump or use of reserved bytes.
