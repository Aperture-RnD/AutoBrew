# ADR-0004: Sensor-agnostic channel/output model

- **Status:** Accepted (2026-10-22) · **Amended by [ADR-0007](ADR-0007-monitor-only-scope.md)
  (2026-10-27):** outputs are indicator-only (`led`, `buzzer`, `rgb_led`, `display`); the
  hysteresis control rule became an alert rule (`trigger` above/below/outside, `low`,
  `high`, `hysteresis`); `defaultMinOffS`, `minOnS`/`minOffS` and actuator kinds were
  removed. Values use 0.0001 resolution (ADR-0002 rev. 2). The channel model below is
  unchanged.

## Context
Sensors and actuators are not chosen yet (candidates include a temperature probe,
temperature/humidity/pressure combo, airlock activity sensor, hydrometer/SG sensor, CO2
sensor; outputs LEDs, a heater/fridge relay, fan). Hardware bring-up starts later, but the
protocol, backend and UI must be built now and must not need rewriting when parts change.

## Decision
- Nodes describe themselves with **capabilities** and report generic typed **channels**
  `{ch, kind, unit, value, status}` and **outputs** `{id, kind, state, level?}`.
- An extensible, append-only **catalog** (`shared/src/catalog.ts`, mirrored as X-macro
  tables in `autobrew_protocol.h`) defines for each kind: on-air code, single canonical SI
  unit, plausible range, display precision; for outputs: level support and a default
  minimum off-time (compressor/relay protection).
- One canonical unit per kind (degC, %RH, hPa, kPa, SG, ppm, 1/min, pH, lx, V); UIs
  convert for display (e.g. °F). No unit conversion in firmware or the backend.
- Out-of-range or failed readings are reported as `status: "fault"` with `value: null`
  (never a sentinel number).
- Automatic control is a generic **hysteresis rule** (channel + setpoint + hysteresis +
  direction raise/lower + min on/off time → output), one per output. Safety interlocks are
  node-local and not configurable from the cloud.
- Fixed limits: 8 channels, 4 outputs per node (sized for the BLE MTU, ADR-0002).
- The node firmware hides hardware behind a driver HAL with a **simulated driver**.

## Alternatives considered
- Fixed schema with named fields (`temperatureC`, `heaterOn`): simplest, but every sensor
  change ripples through firmware, gateway, rule, API, DB and UI.
- Free-form key/value readings: maximally flexible but unvalidatable (no ranges, no units)
  — incompatible with strict input validation.

## Consequences
- Adding a sensor of an existing kind: driver only. New physical quantity: one catalog
  entry in TS + C (CI test enforces they match), no backend/UI change.
- Range validation happens at every layer from the same numbers.
- Brewer features (profiles, alerts, stalled-fermentation detection) key off `kind`
  (e.g. `temperature`, `airlock_activity`, `specific_gravity`) rather than part numbers.
