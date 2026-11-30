/**
 * Physical signal models for simulated sensors. Pure functions of elapsed time plus a
 * seeded noise source, quantized to the 0.0001 on-air grid (ADR-0002 rev. 2), so every
 * generated value passes the shared `Channel` schema.
 *
 * The models are deliberately simple but brewer-plausible: a logistic gravity curve
 * (lag -> active -> conditioning), airlock activity proportional to the gravity drop
 * rate, and fermentation temperature = setpoint + exotherm + ambient wobble.
 */
import { CHANNEL_KINDS, quantize, type ChannelKind } from '@autobrew/shared';
import type { Rng } from './rng.js';

const HOUR = 3_600_000;

/** A fermentation style profile (cloud-side "batch" knowledge the UI also uses). */
export interface FermentationProfile {
  name: string;
  /** Temperature the brewer holds the fermenter at (degC). */
  targetTempC: number;
  /** Style temperature band used for the out-of-range alert rule (degC). */
  band: { low: number; high: number };
  /** Original and final gravity. */
  og: number;
  fg: number;
  /** Hours before visible activity starts. */
  lagH: number;
  /** Hours from end of lag to ~95 % attenuation. */
  activeH: number;
  /** Peak airlock activity (bubbles/min). */
  airlockPeak: number;
  /** Temperature rise from yeast activity at peak (degC). */
  exothermC: number;
}

/** Built-in profiles. Numbers are typical homebrew values, not lab data. */
export const PROFILES = {
  ale: { name: 'American ale', targetTempC: 19, band: { low: 17.5, high: 21 }, og: 1.052, fg: 1.012, lagH: 8, activeH: 96, airlockPeak: 45, exothermC: 1.2 },
  lager: { name: 'Lager', targetTempC: 10, band: { low: 8.5, high: 12 }, og: 1.048, fg: 1.01, lagH: 24, activeH: 240, airlockPeak: 18, exothermC: 0.6 },
  mead: { name: 'Traditional mead', targetTempC: 20, band: { low: 16, high: 24 }, og: 1.11, fg: 1.0, lagH: 24, activeH: 600, airlockPeak: 12, exothermC: 0.8 },
} as const satisfies Record<string, FermentationProfile>;
export type ProfileName = keyof typeof PROFILES;

/** Fraction of the gravity drop completed `h` hours after pitching (logistic, 0..1). */
export function attenuation(p: FermentationProfile, h: number): number {
  if (h <= 0) return 0;
  const mid = p.lagH + p.activeH / 2.5;
  const k = p.activeH / 7; // ~95 % done at lag + activeH
  const raw = 1 / (1 + Math.exp(-(h - mid) / k));
  const at0 = 1 / (1 + Math.exp(mid / k));
  return Math.max(0, (raw - at0) / (1 - at0));
}

/** Options that bend the normal curve (stall, temperature excursions). */
export interface CurveOptions {
  /** Hours after pitching at which the gravity stops falling (stalled fermentation). */
  stallAtH?: number;
  /** Extra temperature offset (degC) as a function of hours (fridge failure, heat wave). */
  tempOffset?: (h: number) => number;
  /** Replace the target temperature from this hour (e.g. lager diacetyl rest). */
  restAtH?: number;
  restTempC?: number;
}

/** Specific gravity at hour `h`. */
export function gravityAt(p: FermentationProfile, h: number, o: CurveOptions = {}): number {
  const eff = o.stallAtH === undefined ? h : Math.min(h, o.stallAtH);
  return p.og - (p.og - p.fg) * attenuation(p, eff);
}

/** Airlock activity (1/min) at hour `h`: proportional to the gravity drop rate. */
export function airlockAt(p: FermentationProfile, h: number, o: CurveOptions = {}): number {
  if (o.stallAtH !== undefined && h > o.stallAtH) {
    // After a stall, CO2 release decays to (almost) nothing within ~12 h.
    return airlockAt(p, o.stallAtH) * Math.exp(-(h - o.stallAtH) / 4);
  }
  const dh = 0.5;
  const rate = (gravityAt(p, h) - gravityAt(p, h + dh)) / dh; // SG points per hour
  const peakRate = (p.og - p.fg) * (7 / p.activeH) / 4; // logistic max slope
  return Math.max(0, (p.airlockPeak * rate) / peakRate);
}

/** Fermenter temperature (degC) at hour `h`, before noise. */
export function temperatureAt(p: FermentationProfile, h: number, o: CurveOptions = {}): number {
  const base = o.restAtH !== undefined && o.restTempC !== undefined && h >= o.restAtH ? o.restTempC : p.targetTempC;
  const activity = airlockAt(p, h, o) / p.airlockPeak; // 0..~1
  const ambient = 0.15 * Math.sin((2 * Math.PI * h) / 24); // day/night wobble in the fridge
  return base + p.exothermC * activity + ambient + (o.tempOffset?.(h) ?? 0);
}

/** A signal: true physical value of one channel at simulation time `tMs`. */
export type Signal = (tMs: number) => number;

/** Builds the standard fermenter signals for a profile pitched at `pitchMs`. */
export function fermenterSignals(
  p: FermentationProfile,
  pitchMs: number,
  rng: Rng,
  o: CurveOptions = {},
): Record<'temperature' | 'specific_gravity' | 'airlock_activity', Signal> {
  const h = (t: number): number => (t - pitchMs) / HOUR;
  // Independent noise streams so channels don't share random draws.
  const nT = rng.fork('temp');
  const nG = rng.fork('sg');
  const nA = rng.fork('airlock');
  return {
    temperature: (t) => temperatureAt(p, h(t), o) + 0.03 * nT.normal(),
    specific_gravity: (t) => gravityAt(p, h(t), o) + 0.0002 * nG.normal(),
    airlock_activity: (t) => Math.max(0, airlockAt(p, h(t), o) * (1 + 0.08 * nA.normal())),
  };
}

/** Ambient humidity around the fermenter (%RH). */
export function humiditySignal(rng: Rng): Signal {
  const n = rng.fork('rh');
  return (t) => 55 + 6 * Math.sin((2 * Math.PI * t) / (24 * HOUR)) + 0.5 * n.normal();
}

/** Clamps to the kind's plausible range and quantizes to 0.0001 (what a node would send). */
export function toReading(kind: ChannelKind, v: number): number {
  const s = CHANNEL_KINDS[kind];
  return quantize(Math.min(s.max, Math.max(s.min, v)));
}
