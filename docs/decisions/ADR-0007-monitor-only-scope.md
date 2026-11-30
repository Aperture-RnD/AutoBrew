# ADR-0007: Monitor-only scope — indicator outputs and alert rules

- **Status:** Accepted (2026-10-27)
- **Amends:** ADR-0004 (output kinds, rule shape). Wire/BLE protocol v1 had not been
  released (no firmware, no stored data), so v1 is amended in place instead of bumping
  `v` / `AB_PROTO_VERSION`.

## Context
The team decided on 2026-10-27 that AutoBrew **monitors** fermentation and never acts on
the brew: no heaters, coolers, pumps, valves, or relays switching other equipment. This
removes the hardest safety problem (a remote command or a bug overheating a fermenter,
or a compressor short-cycling) and the liability that comes with it.

The ECE 513 rubric still requires at least two LEDs/actuators per node, automatic control
from sensor readings, and a manual override from the web app. The 2B contracts modelled
actuators (`heater`, `cooler`, `relay`, …), hysteresis rules with a raise/lower direction,
and compressor-protection dwell times (`minOnS`/`minOffS`, `defaultMinOffS`).

## Decision
1. **Outputs are indicators.** Output kinds are `led` (1), `buzzer` (8), `rgb_led` (10)
   and `display` (11). Codes 2 relay, 3 heater, 4 cooler, 5 fan, 6 pump, 7 valve and
   9 generic are **retired** and must never be reused (`RETIRED_OUTPUT_KIND_CODES`; the C
   decoders reject them as unknown). `defaultMinOffS` is removed. `level` (1–100 %) means
   brightness/volume for `led`, `rgb_led`, `display`.
2. **Rules are alert rules** — "drive an indicator while a channel is outside a band",
   keeping the generic *channel + threshold(s) + hysteresis → output* shape:
   `{output, ch, trigger: "above"|"below"|"outside", low, high, hysteresis, enabled}`.
   - active (indicator on): `above` v > high · `below` v < low · `outside` either;
   - clears (off) only once back inside by ≥ hysteresis (v ≤ high − h, v ≥ low + h);
   - in between: hold (no flicker);
   - **fail-loud**: channel faulted or missing → indicator **on**;
   - disabled rule → off; at most one rule per indicator.
   `direction`, `setpoint`, `minOnS`, `minOffS` are removed. The on-air rule record keeps
   its 16-byte size (`low`, `high`, `hysteresis` as int32), so no frame size changes.
   One reference implementation per language: `evaluateRule()` (shared) and
   `ab_rule_eval()` (C), checked against the same vector table.
3. **Modes stay.** `auto` = rules drive indicators; `manual` = indicators hold the state
   set by `setOutput` (manual override, e.g. silence a buzzer, test an LED). Link loss
   while in `manual` reverts to `auto` (`link_loss_fallback`), so an alert can't remain
   silenced while nobody can see the dashboard.
4. **Retired codes:** fault bit 2 `interlock_tripped` and reject reason 7
   `safety_interlock` (no interlocks without actuators). `output_fault` stays (indicator
   driver error).
5. Copy and UI must not suggest AutoBrew heats or cools anything (phase 2E).

## Alternatives considered
- **Keep actuator kinds but disable them:** dead code paths that still need safety
  reasoning, threat-model entries and tests; and a risk of re-enabling them by accident.
- **Separate alert-rule type alongside hysteresis control rules:** two rule engines on a
  node with nothing to control.
- **Band as `{setpoint, tolerance}`:** symmetric only; real style ranges (e.g. 17.5–21 °C
  for an ale) and one-sided alerts (airlock activity too low) need explicit low/high.

## Consequences
- The highest-impact threat class (unsafe actuation, replay of "heater on") disappears.
  What remains is **alert integrity**: an attacker or bug that silences indicators
  (manual mode + `setOutput off`, disabled rule) could hide a problem. Mitigations: the
  cloud derives out-of-range/stall alerts from readings, not from indicator states; the UI
  shows manual mode and disabled rules prominently; link-loss reverts to auto; commands
  are owner-only, replay-protected and acked with device-reported state.
- Brewer value is unchanged: style temperature bands, out-of-range alerts and stall
  detection are all expressible as alert rules or cloud-side analysis.
- Firmware drivers for heaters/relays are out of scope; adding an actuator later requires
  a new ADR, a new output kind, and a full safety design (interlocks, dwell times).
