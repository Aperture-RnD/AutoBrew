/**
 * @autobrew/simulator — deterministic, transport-agnostic AutoBrew device simulator.
 * Browser-safe (no Node built-ins outside `cli.ts`). See README.md for usage with MSW
 * (web), the MQTT sim-gateway (cloud/local) and tests.
 */
export * from './events.js';
export * from './rng.js';
export * from './signals.js';
export * from './devices.js';
export * from './simulation.js';
export * from './fleet.js';
export * from './ingest.js';
export * from './scenarios/index.js';
export * from './mock-api.js';
export * from './realtime.js';
