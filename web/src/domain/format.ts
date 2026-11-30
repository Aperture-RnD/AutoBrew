/**
 * Display formatting for sensor values and times. Everything is driven by the shared
 * catalog (ADR-0004): the UI never assumes which sensors a node has.
 */
import { CHANNEL_KINDS, type ChannelKind, type Unit } from "@autobrew/shared";
import type { TemperatureUnit } from "../lib/prefs";

/** Display symbol for each canonical unit. */
const UNIT_SYMBOL: Record<Unit, string> = {
  "1": "",
  degC: "°C",
  "%RH": "% RH",
  hPa: "hPa",
  kPa: "kPa",
  SG: "SG",
  ppm: "ppm",
  "1/min": "/min",
  pH: "pH",
  lx: "lx",
  V: "V",
};

/** A value converted for display, plus its unit symbol. */
export interface DisplayValue {
  readonly value: number;
  readonly unit: string;
  readonly decimals: number;
}

/** Converts a canonical value to the user's preferred display unit. */
export function toDisplay(
  kind: ChannelKind,
  value: number,
  tempUnit: TemperatureUnit,
): DisplayValue {
  const spec = CHANNEL_KINDS[kind];
  if (spec.unit === "degC" && tempUnit === "F") {
    return { value: (value * 9) / 5 + 32, unit: "°F", decimals: spec.decimals };
  }
  return { value, unit: UNIT_SYMBOL[spec.unit], decimals: spec.decimals };
}

/** Converts a display-unit value back to the canonical unit (for rule setpoints). */
export function fromDisplay(kind: ChannelKind, value: number, tempUnit: TemperatureUnit): number {
  if (CHANNEL_KINDS[kind].unit === "degC" && tempUnit === "F") return ((value - 32) * 5) / 9;
  return value;
}

/** Converts a temperature *difference* (hysteresis) between units. */
export function deltaToDisplay(
  kind: ChannelKind,
  delta: number,
  tempUnit: TemperatureUnit,
): number {
  return CHANNEL_KINDS[kind].unit === "degC" && tempUnit === "F" ? (delta * 9) / 5 : delta;
}

/** Inverse of {@link deltaToDisplay}. */
export function deltaFromDisplay(
  kind: ChannelKind,
  delta: number,
  tempUnit: TemperatureUnit,
): number {
  return CHANNEL_KINDS[kind].unit === "degC" && tempUnit === "F" ? (delta * 5) / 9 : delta;
}

/** Unit symbol a kind is displayed in. */
export function displayUnit(kind: ChannelKind, tempUnit: TemperatureUnit): string {
  return toDisplay(kind, 0, tempUnit).unit;
}

/** Formats a reading, e.g. `19.75 °C`, `1.048 SG`. */
export function formatReading(kind: ChannelKind, value: number, tempUnit: TemperatureUnit): string {
  const d = toDisplay(kind, value, tempUnit);
  const num = d.value.toLocaleString(undefined, {
    minimumFractionDigits: d.decimals,
    maximumFractionDigits: d.decimals,
  });
  return d.unit ? `${num} ${d.unit}` : num;
}

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/** "12 seconds ago", "3 minutes ago", "yesterday"… relative to `now`. */
export function formatRelative(iso: string, now: number = Date.now()): string {
  const diffS = Math.round((Date.parse(iso) - now) / 1000);
  const abs = Math.abs(diffS);
  if (abs < 60) return RELATIVE.format(diffS, "second");
  if (abs < 3600) return RELATIVE.format(Math.round(diffS / 60), "minute");
  if (abs < 86_400) return RELATIVE.format(Math.round(diffS / 3600), "hour");
  return RELATIVE.format(Math.round(diffS / 86_400), "day");
}

const DATE_TIME = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

/** Absolute local date-time for tooltips and tables. */
export function formatDateTime(iso: string): string {
  return DATE_TIME.format(new Date(iso));
}

const TIME_ONLY = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

/** Short local time for chart axes. */
export function formatTime(ms: number): string {
  return TIME_ONLY.format(new Date(ms));
}
