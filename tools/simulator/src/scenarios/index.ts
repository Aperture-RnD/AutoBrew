/**
 * Scenario framework: a scenario is a named, documented timeline applied to the standard
 * fleet. Scenarios are composable (`composeScenarios`) and deterministic (seeded PRNG,
 * simulated clock). Run them fast-forward (`runScenario`) or incrementally/real time
 * (`createScenario` + `Simulation.advanceTo` / `startRealtime`).
 */
import { createFleet, type Fleet, type FleetOptions } from '../fleet.js';
import type { SimEvent } from '../events.js';
import { Simulation, type SimulationOptions } from '../simulation.js';
import { SCENARIO_LIST } from './library.js';

/** Context handed to a scenario's `build`. */
export interface ScenarioContext {
  sim: Simulation;
  fleet: Fleet;
  /** Simulation start (epoch ms). */
  t0: number;
  /** Schedules `fn` at `offsetMs` after the start. */
  at: (offsetMs: number, fn: (t: number) => void) => void;
}

/** A scenario definition. */
export interface Scenario {
  /** Kebab-case identifier (CLI `--scenario`). */
  name: string;
  /** One-line title for pickers. */
  title: string;
  /** What happens, for humans. */
  description: string;
  /** The key property the test suite asserts for this scenario. */
  asserts: string;
  /** Default length of the timeline. */
  durationMs: number;
  /** Fleet configuration. */
  fleet?: FleetOptions;
  /** Registers the scenario's timeline on the simulation. */
  build(ctx: ScenarioContext): void;
}

/** Options for creating/running a scenario. */
export interface RunOptions extends SimulationOptions {
  /** Override the scenario's duration. */
  durationMs?: number;
}

/** A prepared (not yet run) scenario. */
export interface PreparedScenario {
  scenario: Scenario;
  sim: Simulation;
  fleet: Fleet;
  /** Simulation time at which the timeline ends. */
  endMs: number;
}

/** The finished result of a fast-forward run. */
export interface ScenarioRun extends PreparedScenario {
  events: SimEvent[];
}

/** All built-in scenarios by name. */
export const SCENARIOS: ReadonlyMap<string, Scenario> = new Map(SCENARIO_LIST.map((s) => [s.name, s]));

/** Names of the built-in scenarios, in documentation order. */
export const SCENARIO_NAMES: readonly string[] = SCENARIO_LIST.map((s) => s.name);

/** Looks up a scenario by name (throws with the list of valid names). */
export function getScenario(name: string): Scenario {
  const s = SCENARIOS.get(name);
  if (!s) throw new Error(`unknown scenario "${name}"; available: ${SCENARIO_NAMES.join(', ')}`);
  return s;
}

/** Builds a scenario's simulation without advancing time (for incremental / real-time use). */
export function createScenario(scenario: string | Scenario, opts: RunOptions = {}): PreparedScenario {
  const s = typeof scenario === 'string' ? getScenario(scenario) : scenario;
  const sim = new Simulation(opts);
  const fleet = createFleet(sim, s.fleet);
  const t0 = sim.startMs;
  s.build({ sim, fleet, t0, at: (off, fn) => {
      sim.schedule(t0 + off, fn);
    } });
  return { scenario: s, sim, fleet, endMs: t0 + (opts.durationMs ?? s.durationMs) };
}

/** Runs a scenario fast-forward to its end and returns the full ordered event stream. */
export function runScenario(scenario: string | Scenario, opts: RunOptions = {}): ScenarioRun {
  const p = createScenario(scenario, opts);
  p.sim.advanceTo(p.endMs);
  return { ...p, events: p.sim.events };
}

/**
 * Composes scenarios into one timeline on a shared fleet: fleet options merge left to
 * right, the duration is the longest, and every `build` runs in order. Example:
 * `composeScenarios('outage-plus-fault', '...', getScenario('gateway-outage-backfill'),
 * getScenario('sensor-disconnect-reconnect'))`.
 */
export function composeScenarios(name: string, description: string, ...parts: Scenario[]): Scenario {
  return {
    name,
    title: parts.map((p) => p.title).join(' + '),
    description,
    asserts: parts.map((p) => p.asserts).join(' AND '),
    durationMs: Math.max(...parts.map((p) => p.durationMs)),
    fleet: Object.assign({}, ...parts.map((p) => p.fleet ?? {})) as FleetOptions,
    build: (ctx) => {
      for (const p of parts) p.build(ctx);
    },
  };
}
