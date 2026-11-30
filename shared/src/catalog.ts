/**
 * Sensor-agnostic channel/output catalog (ADR-0004, revised by ADR-0007 and ADR-0002 rev. 2).
 *
 * Nodes never name a sensor part number. They report generic, typed *channels*
 * (`{ch, kind, unit, value}`) and *indicator outputs* (`{id, kind, state}`). The catalog
 * defines, per kind: its on-air code, its single canonical SI unit, and the physically
 * plausible value range every layer validates against.
 *
 * AutoBrew is MONITOR-ONLY (ADR-0007): outputs are indicators (LEDs, buzzer, display) that
 * tell the brewer something; nothing in the catalog heats, cools, pumps or switches mains.
 *
 * Extending: to support a new sensor, add a driver on the node and (only if the quantity
 * is new) append a catalog entry here AND the matching `AB_KIND_*` / `AB_UNIT_*` /
 * `AB_OUT_*` constant in `firmware/protocol/autobrew_protocol.h`. Codes are append-only:
 * never renumber or reuse one, including the RETIRED codes listed below.
 * `test/catalog-sync.test.ts` fails if the TS catalog and the C header disagree.
 */
import { z } from 'zod';

/** Canonical units. One unit per kind; UIs convert for display (e.g. degC -> degF). */
export const UNITS = {
  '1': { code: 0, label: 'dimensionless' },
  degC: { code: 1, label: 'degrees Celsius' },
  '%RH': { code: 2, label: 'percent relative humidity' },
  hPa: { code: 3, label: 'hectopascal (absolute)' },
  kPa: { code: 4, label: 'kilopascal (gauge)' },
  SG: { code: 5, label: 'specific gravity' },
  ppm: { code: 6, label: 'parts per million' },
  '1/min': { code: 7, label: 'events per minute' },
  pH: { code: 8, label: 'pH' },
  lx: { code: 9, label: 'lux' },
  V: { code: 10, label: 'volt' },
} as const;

export type Unit = keyof typeof UNITS;
export const UNIT_NAMES = Object.keys(UNITS) as [Unit, ...Unit[]];
export const UnitSchema = z.enum(UNIT_NAMES);

/**
 * Fixed-point scale used on the BLE link: values travel as int32 TEN-THOUSANDTHS of the
 * kind's canonical unit (ADR-0002 rev. 2), e.g. 1.0123 SG -> 10123, 19.5 degC -> 195000.
 * JSON values must therefore have at most {@link VALUE_DECIMALS} decimal places.
 */
export const ON_AIR_VALUE_SCALE = 10_000;
/** Resolution of every measured value and rule threshold: 0.0001 of the canonical unit. */
export const VALUE_DECIMALS = 4;
/**
 * Largest magnitude any value may have: |v| * 10^4 must fit int32 (< 2^31 = 2 147 483 648),
 * so |v| <= 214 748.3647. We use a round 200 000, which every catalog range respects.
 */
export const VALUE_ABS_MAX = 200_000;

/** Static description of one channel kind. */
export interface ChannelKindSpec {
  /** On-air code (u8). Append-only. */
  readonly code: number;
  /** The only unit this kind may be reported in. */
  readonly unit: Unit;
  /** Inclusive plausible range; values outside it must be reported as `status: "fault"`. */
  readonly min: number;
  readonly max: number;
  /** Display precision hint for UIs (<= VALUE_DECIMALS). */
  readonly decimals: number;
  /** Human label. */
  readonly label: string;
}

/**
 * Channel kinds. Ranges are deliberately wider than any brewing use but tight enough to
 * reject garbage. Every bound satisfies |bound| * 10^4 < 2^31 (checked by tests on both
 * the TS and the C side). `light` at 200 000 lx -> 2 000 000 000 still fits; `generic`
 * was shrunk from +-10^6 to +-200 000 for the 0.0001 resolution.
 */
export const CHANNEL_KINDS = {
  temperature: { code: 1, unit: 'degC', min: -40, max: 150, decimals: 2, label: 'Temperature' },
  humidity: { code: 2, unit: '%RH', min: 0, max: 100, decimals: 1, label: 'Relative humidity' },
  pressure: { code: 3, unit: 'hPa', min: 300, max: 1200, decimals: 1, label: 'Barometric pressure' },
  vessel_pressure: { code: 4, unit: 'kPa', min: -100, max: 600, decimals: 1, label: 'Vessel pressure' },
  specific_gravity: { code: 5, unit: 'SG', min: 0.95, max: 1.2, decimals: 4, label: 'Specific gravity' },
  co2: { code: 6, unit: 'ppm', min: 0, max: 100_000, decimals: 0, label: 'CO2 concentration' },
  airlock_activity: { code: 7, unit: '1/min', min: 0, max: 1000, decimals: 1, label: 'Airlock activity' },
  ph: { code: 8, unit: 'pH', min: 0, max: 14, decimals: 2, label: 'pH' },
  light: { code: 9, unit: 'lx', min: 0, max: 200_000, decimals: 0, label: 'Illuminance' },
  voltage: { code: 10, unit: 'V', min: 0, max: 60, decimals: 2, label: 'Voltage' },
  generic: { code: 11, unit: '1', min: -200_000, max: 200_000, decimals: 4, label: 'Generic value' },
} as const satisfies Record<string, ChannelKindSpec>;

export type ChannelKind = keyof typeof CHANNEL_KINDS;
export const CHANNEL_KIND_NAMES = Object.keys(CHANNEL_KINDS) as [ChannelKind, ...ChannelKind[]];
export const ChannelKindSchema = z.enum(CHANNEL_KIND_NAMES);

/** Static description of one indicator output kind. */
export interface OutputKindSpec {
  readonly code: number;
  /** Whether the output accepts a 1-100 % level (brightness / volume) in addition to on/off. */
  readonly supportsLevel: boolean;
  readonly label: string;
}

/**
 * Indicator output kinds (ADR-0007, monitor-only). An indicator only informs the brewer;
 * none of these acts on the brew. Firmware decides how "on" looks (e.g. an `rgb_led`
 * shows its alert colour, a `display` shows the alert screen).
 */
export const OUTPUT_KINDS = {
  led: { code: 1, supportsLevel: true, label: 'Indicator LED' },
  buzzer: { code: 8, supportsLevel: false, label: 'Buzzer' },
  rgb_led: { code: 10, supportsLevel: true, label: 'RGB status LED' },
  display: { code: 11, supportsLevel: true, label: 'Status display' },
} as const satisfies Record<string, OutputKindSpec>;

/**
 * Output-kind codes retired by ADR-0007 (relay 2, heater 3, cooler 4, fan 5, pump 6,
 * valve 7, generic 9). They must never be reused; receivers reject them as unknown.
 */
export const RETIRED_OUTPUT_KIND_CODES = [2, 3, 4, 5, 6, 7, 9] as const;

export type OutputKind = keyof typeof OUTPUT_KINDS;
export const OUTPUT_KIND_NAMES = Object.keys(OUTPUT_KINDS) as [OutputKind, ...OutputKind[]];
export const OutputKindSchema = z.enum(OUTPUT_KIND_NAMES);

/** Looks up a channel kind spec. */
export function channelKind(kind: ChannelKind): ChannelKindSpec {
  return CHANNEL_KINDS[kind];
}

/** Looks up an output kind spec. */
export function outputKind(kind: OutputKind): OutputKindSpec {
  return OUTPUT_KINDS[kind];
}

/** True if `value` lies within the plausible range of `kind` (inclusive). */
export function inKindRange(kind: ChannelKind, value: number): boolean {
  const spec = CHANNEL_KINDS[kind];
  return Number.isFinite(value) && value >= spec.min && value <= spec.max;
}

/**
 * True if `value` is exactly representable on the BLE link, i.e. it has at most four
 * decimal places (within floating-point noise) and |value| <= VALUE_ABS_MAX. A gateway
 * converting `int32 / 10^4` to JSON always produces such values.
 */
export function isOnAirValue(value: number): boolean {
  if (!Number.isFinite(value) || Math.abs(value) > VALUE_ABS_MAX) return false;
  const scaled = value * ON_AIR_VALUE_SCALE;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
}

/** Converts a value to its on-air int32 ten-thousandths. Throws if not representable. */
export function toOnAir(value: number): number {
  if (!isOnAirValue(value)) throw new RangeError('value not representable at 0.0001 resolution');
  return Math.round(value * ON_AIR_VALUE_SCALE);
}

/** Converts on-air int32 ten-thousandths back to the JSON value (exact to 4 decimals). */
export function fromOnAir(scaled: number): number {
  return Number((scaled / ON_AIR_VALUE_SCALE).toFixed(VALUE_DECIMALS));
}

/** Rounds an arbitrary number to the 0.0001 grid (used by simulators and drivers). */
export function quantize(value: number): number {
  return fromOnAir(Math.round(value * ON_AIR_VALUE_SCALE));
}
