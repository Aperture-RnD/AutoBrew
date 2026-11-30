# Phase 2F — nRF52840 sensor node firmware (nRF Connect SDK / Zephyr)

**Status:** not started · **Prereq (user):** nRF Connect SDK + toolchain installed
(nRF Connect for Desktop → Toolchain Manager, or `nrfutil toolchain-manager`); board
identified (exact nRF52840 dev board variant / Zephyr board target).

## Goal
A safe, secure, sensor-agnostic node that measures, controls its output automatically,
and accepts authenticated commands — with behavior that stays safe when everything else fails.

## Must read
`CLAUDE.md` (esp. §1.2 node rules, §6 firmware rules) · `firmware/protocol/` ·
`docs/decisions/` (encoding, channel model) · `docs/security/threat-model.md`.

## Owned paths
`firmware/node-nrf52840/`

## Tasks
1. Zephyr app skeleton (west manifest or NCS workspace app), board overlay(s), `prj.conf`
   with no secrets, Kconfig for node ID source (FICR device ID → stable unique node ID).
2. **Sensor HAL**: interface for channels (init, sample, kind/unit/range); a **simulated
   driver** (deterministic + noise) selectable by Kconfig; real drivers added once sensors
   are chosen (Zephyr sensor API).
3. **Control engine**: generic hysteresis rule per output (channel, setpoint, band,
   min on/off time), modes auto/manual; manual override expires or returns to auto on
   command; **safety interlocks** (hard limits, sensor-fault → output off/safe state,
   max duty) enforced regardless of mode. Thoroughly commented.
4. **BLE peripheral**: GATT per `firmware/protocol/`; LESC pairing, bonding, filter accept
   list after bonding, characteristics require encryption+authentication; command
   validation (schema, range, seq replay window, expiry); ack notify with reported state.
   Link loss → revert to auto after timeout.
5. Outputs: LEDs/actuators via devicetree aliases; status LED patterns for mode/link.
6. Robustness: watchdog, bounded queues, no heap in hot paths, logging without secrets.
7. MCUboot + signed images (dev key generated into `secrets/`, never committed);
   document APPROTECT for production.
8. ztest unit tests for control engine, command validation, encoding (native_sim/qemu).

## Standards
SEI CERT C, ETSI EN 303 645 (§5.3 updates, §5.5 comms, §5.12 input validation), Zephyr
coding style + clang-format.

## Definition of done / Verification
- `west twister -T firmware/node-nrf52840/tests -p native_sim` passes.
- `west build -b <board>` succeeds with warnings-as-errors.
- On hardware: advertises, bonds with LESC, periodic readings notify, auto rule toggles
  output, write without encryption is rejected, invalid/replayed commands rejected.
- Binaries scanned: `npm run scan:artifacts`.
