# AutoBrew sensor node (nRF52840, nRF Connect SDK v3.4.2)

Monitor-only fermentation node (ADR-0007). It measures brew and ambient conditions,
drives indicator LEDs from generic **alert rules** (automatic mode), accepts authenticated
**commands** from the ESP32-S3 gateway over LESC-secured BLE (manual override, rule and
interval changes), and falls back to automatic mode when the gateway link is lost.

Protocol: [`../protocol/README.md`](../protocol/README.md) (GATT layout, frames, command
order). Pairing: ADR-0006 rev. 2. Channel model: ADR-0004 / ADR-0007.

## Layout

| Path                                            | What                                                                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/`                                     | Pure C11, host-tested: `ab_ctrl` (control engine), `ab_cmd_proc` (command processing), `ab_util` (persist codec, sensor-value conversion, passkey, simulator) |
| `src/main.c`                                    | Boot sequence, event loop (sampling, rules, commands, link supervision), watchdog                                                                             |
| `src/ble.c`                                     | GATT peripheral, pairing window, accept list, security timeout                                                                                                |
| `src/sensors.c`                                 | Sensor HAL: simulated driver or DS18B20 + SHT30 (Zephyr sensor API)                                                                                           |
| `src/indicators.c`                              | Indicator LEDs from devicetree aliases `ab-ind0..3`, identify blink                                                                                           |
| `src/storage.c`                                 | Settings/NVS: command counters + config record, device passkey                                                                                                |
| `src/shell_cmds.c`                              | USB-console provisioning commands (`autobrew label/status/unpair`)                                                                                            |
| `boards/promicro_nrf52840_nrf52840_uf2.overlay` | Pins: indicators, 1-Wire, I2C sensors, watchdog                                                                                                               |
| `tests/core/`                                   | ztest suite (also run on the host by `tests/host/run.mjs`)                                                                                                    |

## Hardware

**Board:** "Pro Micro nRF52840" (nice!nano-compatible clone). Zephyr board target
**`promicro_nrf52840/nrf52840/uf2`** (upstream Zephyr board `boards/others/promicro_nrf52840`;
the `uf2` variant links the app for the Adafruit nRF52 UF2 bootloader with the S140 v6
flash layout and emits `zephyr.uf2`). There is no SWD probe; flashing is UF2 drag-and-drop.

### Channels and indicators

| Id    | Kind               | Source                          | Default alert rule                                           |
| ----- | ------------------ | ------------------------------- | ------------------------------------------------------------ |
| ch 0  | temperature (degC) | DS18B20 waterproof probe (brew) | indicator 0 ON while outside 18.0–22.0 degC (hysteresis 0.5) |
| ch 1  | temperature (degC) | SHT30 (ambient)                 | indicator 1 ON while above 28.0 degC (hysteresis 0.5)        |
| ch 2  | humidity (%RH)     | SHT30 (ambient)                 | —                                                            |
| out 0 | led                | red LED P0.02 (brew alert)      |                                                              |
| out 1 | led                | blue LED P1.15 (room alert)     |                                                              |

Defaults come from Kconfig (`CONFIG_AUTOBREW_DEFAULT_*`); the cloud replaces them with
`setRule`. A missing, failed or implausible sensor reports `status: fault` and turns the
indicator of any rule on that channel **on** (fail-loud). A DS18B20 reading of exactly
85.0000 degC (its power-on register value) is treated as a fault.

### Wiring

Pins of the team breadboard, found by Daniel's bring-up sketch
(`bringup/breadboard_test/breadboard_test.ino`, Arduino) and set in the board overlay. Board
pins as printed on Pro Micro / nice!nano boards (`024` = `P0.24`).

| Function                 | nRF pin | Pro Micro pin     | Connect to                                                   |
| ------------------------ | ------- | ----------------- | ------------------------------------------------------------ |
| Indicator 0 (brew alert) | P0.02   | `002`             | red LED anode → LED cathode → series resistor → GND          |
| Indicator 1 (room alert) | P1.15   | `115`             | blue LED anode → LED cathode → series resistor → GND         |
| 1-Wire DQ                | P0.24   | `024`             | DS18B20 data (yellow), **4.7 kΩ pull-up to 3.3 V** (VCC pin) |
| DS18B20 power            | —       | VCC (3.3 V) / GND | DS18B20 red → VCC, black → GND (no parasite power)           |
| I2C SDA                  | P0.06   | `006`             | SHT30 SDA (white)                                            |
| I2C SCL                  | P0.08   | `008`             | SHT30 SCL (yellow)                                           |
| SHT30 power              | —       | VCC (3.3 V) / GND | SHT30 VIN/GND; ADDR low → address 0x44                       |

The SHT30 is moved off the board's default `i2c0` pins with a pinctrl override in the
overlay. Most SHT30 breakouts already have I2C pull-ups; if yours has none, add 4.7 kΩ from
SDA and SCL to 3.3 V. Never feed 5 V into any pin. Use the **VCC (3.3 V)** pin, not RAW/B+.
The on-board LED (P0.15) is not used as an indicator. Moving any sensor or LED is an
overlay-only change, no C code names a pin.

### Bring-up test (Arduino)

`bringup/breadboard_test/breadboard_test.ino` checks the wiring without the real firmware:
it prints both sensors once a second over USB serial (115200 baud) and lights each sensor's
LED while it reads plausibly. Build it with the Adafruit nRF52 board package and the
OneWire, DallasTemperature and Adafruit SHT31 libraries. Flashing it replaces the AutoBrew
firmware; flash `zephyr.uf2` again afterwards.

### Bootloader and application offset

The board ships with the Adafruit nRF52 UF2 bootloader. Check its layout before the first
flash: double-tap RESET (the LED pulses, a USB drive such as `NICENANO` appears) and open
`INFO_UF2.TXT`:

| `INFO_UF2.TXT` says                                | Layout                       | Build target                                                                                              |
| -------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------- |
| `SoftDevice: S140 6.1.1` (or another 6.x/7.x S140) | app at **0x26000**           | `promicro_nrf52840/nrf52840/uf2` (default; matches)                                                       |
| `SoftDevice: not found`                            | app at **0x1000** (MBR only) | `promicro_nrf52840/nrf52840` with `-DCONFIG_BUILD_OUTPUT_UF2=y` (links at 0x1000 via `FLASH_LOAD_OFFSET`) |

The UF2 file carries its own target address, so a mismatched layout is not silently
"fixed" by the bootloader: it overwrites the SoftDevice region or fails to boot. If the
board does not start after flashing, double-tap RESET (the bootloader is untouched) and
flash the other variant. Zephyr does not use the SoftDevice; the region below 0x26000 is
just left alone.

## Build

Use the NCS v3.4.2 toolchain (installed with `nrfutil sdk-manager install v3.4.2`). `west`
must run **from the NCS workspace** (`C:\ncs\v3.4.2`); pass the app by absolute path.
Verified commands (PowerShell, `$app` = absolute path of `firmware\node-nrf52840`):

```powershell
$app = "C:\path\to\AutoBrew\firmware\node-nrf52840"
Set-Location C:\ncs\v3.4.2
# real sensors (DS18B20 + SHT30)
nrfutil sdk-manager toolchain launch --ncs-version v3.4.2 -- `
  west build -p -b promicro_nrf52840/nrf52840/uf2 --no-sysbuild -d "$app\build" "$app"
# simulated sensors (no hardware attached); note the quotes around the -D argument
nrfutil sdk-manager toolchain launch --ncs-version v3.4.2 -- `
  west build -p -b promicro_nrf52840/nrf52840/uf2 --no-sysbuild -d "$app\build_sim" "$app" `
  -- "-DEXTRA_CONF_FILE=overlay-sim.conf"
```

Output: `build\zephyr\zephyr.uf2` (or `build_sim\...`), linked at **0x26000**
("Converted to uf2 ... start address: 0x26000"). About 252 KB flash / 52 KB RAM. Build
outputs are git-ignored. Warnings are errors (`CONFIG_COMPILER_WARNINGS_AS_ERRORS=y`).
After a build, run `npm run scan:artifacts` from the repo root (scans the images for
secrets).

## Flash (UF2)

1. Plug the board into USB.
2. **Double-tap RESET** (or briefly short RST to GND twice within ~0.5 s). The LED
   pulses and a USB drive (e.g. `NICENANO`) appears.
3. Copy `firmware/node-nrf52840/build/zephyr/zephyr.uf2` onto that drive. The board
   flashes and reboots by itself (the drive disappears; Windows may show a harmless
   "not ejected properly" message).
4. A USB serial port (CDC ACM) appears: open it at any baud rate (e.g. PuTTY) for logs and
   the provisioning shell.

Always enter the bootloader with the double-tap (a pin reset). It also resets the node's
hardware watchdog, which a software jump into the bootloader would not.

## Provisioning and pairing (ADR-0006 rev. 2)

1. On first boot the node generates a random 6-digit **pairing passkey** with the
   hardware CSPRNG and stores it in flash. It is never compiled in, logged, or sent.
2. On the USB console run `autobrew label` → prints the node ID (`n-…`) and the passkey.
   Keep both with the node; the claim code comes from `npm run provision` when the node is registered in AWS. Physical access to USB is the same trust level as holding the node (a production node would carry them on a printed label).
3. Claim the node in the web app, then start pairing from the web app (`startPairing` with that passkey) and **power-cycle the node**: an unbonded node opens a
   **120 s pairing window** after every reset and advertises the PAIRABLE flag.
4. The gateway bonds with LESC passkey entry. The window closes on the first bond, or
   after **3 failed attempts** (locked until the next reset). After bonding the node only
   accepts connections from the bonded gateway (filter accept list).
5. Re-pairing to another gateway: `autobrew unpair` on the USB console (deletes the bond
   and reboots, opening a new window).

`autobrew status` shows the bond / window state. Simulator builds also have
`autobrew sim fault <ch> on|off` to demonstrate fail-loud alerts.

## Behaviour summary

- **Sampling** every `CONFIG_AUTOBREW_SAMPLE_PERIOD_S` (5 s); every sample re-evaluates
  the alert rules (in auto) via `ab_rule_eval()`, the same function the cloud tests.
- **Telemetry** notify every report interval (default 10 s; `setReportInterval`).
- **State** notify on every control change and on each authenticated (re)connect.
- **Commands** are processed in the normative order (protocol README §5): decode → target
  → replay → capability → mode → **persist before apply** → apply → ack with the resulting
  state. `setOutput` needs manual mode; `level` is rejected (`unsupported`) because the
  LEDs are on/off only. `identify` blinks indicator 0 without changing its reported state.
- **Link loss:** in manual mode, no authenticated gateway link for
  `CONFIG_AUTOBREW_LINK_LOSS_TIMEOUT_S` (60 s) → auto + `link_loss_fallback` (cleared by
  the next accepted `setMode`). The node always boots in auto.
- **Faults:** `sensor_fault`, `sensor_out_of_range`, `output_fault` (GPIO error),
  `link_loss_fallback`, `watchdog_reset` (previous reset by the watchdog; until next reset),
  `config_invalid` (stored config failed validation; defaults used).

## Security posture

| Control                                                                          | Where                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------ |
| LESC only, MITM, bonding required, 1 bond / 1 connection                         | `prj.conf`                                 |
| Level-4 permissions on every characteristic and CCCD; re-checked in callbacks    | `src/ble.c`                                |
| Pairing only in a 120 s boot window of an unbonded node; 3-failure lockout       | `src/ble.c`                                |
| Static per-device passkey from the CSPRNG; never logged                          | `src/storage.c`, `src/core/ab_util.c`      |
| Filter accept list after bonding; no advertising when unbonded and window closed | `src/ble.c`                                |
| Unauthenticated connections dropped after 30 s                                   | `src/ble.c`                                |
| Exact-length, range, target, replay checks; persist before apply                 | `src/core/ab_cmd_proc.c`, `../protocol`    |
| Bounded command queue (4); ATT error when full; no heap                          | `src/main.c`                               |
| Hardware watchdog (15 s), fed only by the main loop; fatal error → reset         | `src/main.c`, `prj.conf`                   |
| Stored config validated (CRC + ranges) before use                                | `src/core/ab_util.c`, `src/core/ab_ctrl.c` |

**Accepted course-release risks** (to fix before commercial launch):

- **Unsigned firmware updates.** The Adafruit UF2 bootloader accepts any image from anyone
  with USB access. Fix: SWD probe → replace with MCUboot, signed images (key in `secrets/`
  / a KMS-backed signer, never committed), downgrade protection.
- **No APPROTECT / readable flash.** Without a probe we cannot enable APPROTECT, so with
  physical access an attacker can read the passkey and bond keys from flash (and the
  bootloader can be used to dump/replace the app). Fix: enable APPROTECT (and
  `CONFIG_NRF_APPROTECT_LOCK`) in the production image once MCUboot is in place.
- **USB provisioning shell** reveals the passkey to anyone with USB access (the same trust level as holding the node). Fix for production: print the label at manufacturing and build with
  `CONFIG_AUTOBREW_SHELL=n`, or restrict the shell to an unbonded node.
- **Static passkey** can be recovered from a sniffed successful pairing (ADR-0006).

## Tests

```sh
node firmware/node-nrf52840/tests/host/run.mjs          # Windows/any host (gcc, -Werror)
west twister -T firmware/node-nrf52840/tests -p native_sim   # Linux/macOS (ztest)
```

`native_sim` needs a POSIX host and the Windows NCS toolchain ships no QEMU, so on Windows
the same test source runs through the host runner (gcc, C11,
`-Wall -Wextra -Wpedantic -Wconversion -Werror`; ASan/UBSan on POSIX hosts). The ztest
build itself is checked on Windows with
`west build -b qemu_cortex_m3 --no-sysbuild -d "$app\build_ztest" "$app\tests\core"`.
