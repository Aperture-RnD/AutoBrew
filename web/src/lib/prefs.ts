/**
 * Per-browser display preferences (NOT auth state, never tokens). Stored in localStorage
 * as a convenience; every access is wrapped because storage can be unavailable (private
 * mode, blocked site data) and the app must work without it.
 */
import { useSyncExternalStore } from "react";

export type TemperatureUnit = "C" | "F";

const KEY = "autobrew.prefs.temperatureUnit";
const listeners = new Set<() => void>();
/** Used only when storage throws, so the choice still applies for this page view. */
let memoryFallback: TemperatureUnit | null = null;

/** Reads the preferred temperature unit (defaults to °C). */
export function getTemperatureUnit(): TemperatureUnit {
  try {
    return localStorage.getItem(KEY) === "F" ? "F" : "C";
  } catch {
    return "C";
  }
}

/** Saves the preferred temperature unit and notifies subscribers. */
export function setTemperatureUnit(unit: TemperatureUnit): void {
  try {
    localStorage.setItem(KEY, unit);
  } catch {
    // Storage unavailable: the choice lasts for this page view only.
    memoryFallback = unit;
  }
  for (const l of listeners) l();
}

/** Subscribes a listener to preference changes. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React hook for the temperature unit preference. */
export function useTemperatureUnit(): TemperatureUnit {
  return useSyncExternalStore(subscribe, () => memoryFallback ?? getTemperatureUnit());
}
