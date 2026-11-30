/**
 * Real-time playback: drives a simulation's clock from the wall clock (optionally sped
 * up) and hands each event to a callback as it becomes due. This is what a transport
 * (e.g. the phase 2C MQTT sim-gateway) uses; fast-forward is just `sim.advanceTo(end)`.
 * Uses only `setInterval`/`Date.now`, so it works in Node and in browsers.
 */
import type { SimEvent } from './events.js';
import type { Simulation } from './simulation.js';

/** Options for {@link startRealtime}. */
export interface RealtimeOptions {
  /** Simulated ms per wall ms (1 = real time, 60 = a minute per second). Default 1. */
  speed?: number;
  /** Wall-clock tick (ms). Default 200. */
  tickMs?: number;
  /** Stop automatically once simulation time reaches this (epoch ms). */
  untilMs?: number;
  /** Called for every event, in stream order. */
  onEvent(e: SimEvent): void;
  /** Called once when playback stops (by `stop()` or `untilMs`). */
  onDone?(): void;
}

/** Handle to a running playback. */
export interface RealtimeHandle {
  /** Stops playback (idempotent). */
  stop(): void;
  /** Current simulation time. */
  readonly simNow: number;
}

/** Starts real-time playback of `sim` from its current time. */
export function startRealtime(sim: Simulation, o: RealtimeOptions): RealtimeHandle {
  const speed = o.speed ?? 1;
  const wall0 = Date.now();
  const sim0 = sim.now;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    o.onDone?.();
  };
  const tick = (): void => {
    const target = sim0 + (Date.now() - wall0) * speed;
    const capped = o.untilMs === undefined ? target : Math.min(target, o.untilMs);
    for (const e of sim.advanceTo(Math.floor(capped))) o.onEvent(e);
    if (o.untilMs !== undefined && capped >= o.untilMs) stop();
  };
  const timer = setInterval(tick, o.tickMs ?? 200);
  return {
    stop,
    get simNow() {
      return sim.now;
    },
  };
}
