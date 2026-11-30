/** Valid sample messages used as the starting point for accept/reject tests. */
import type { Backfill, CommandAck, State, Telemetry } from '../src/index.js';

export const T0 = Date.parse('2026-10-20T12:00:00.000Z');
export const NODE = 'n-1a2b3c4d5e6f7081';
export const GW = 'gw-a1b2c3d4e5f6';
export const CMD_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** Deep-clones a fixture so tests can mutate freely. */
export function clone<T>(x: T): T {
  return structuredClone(x);
}

export const telemetry: Telemetry = {
  v: 1,
  gatewayId: GW,
  nodeId: NODE,
  seq: 42,
  ts: T0,
  rxTs: T0 + 120,
  mode: 'auto',
  channels: [
    { ch: 0, kind: 'temperature', unit: 'degC', value: 19.5625, status: 'ok' },
    { ch: 1, kind: 'airlock_activity', unit: '1/min', value: null, status: 'fault' },
  ],
  outputs: [
    { id: 0, kind: 'buzzer', state: 'on' },
    { id: 1, kind: 'led', state: 'on', level: 40 },
  ],
  faults: ['sensor_fault'],
};

export const state: State = {
  v: 1,
  gatewayId: GW,
  nodeId: NODE,
  ts: T0,
  fw: '0.1.0',
  proto: 1,
  caps: {
    channels: [
      { ch: 0, kind: 'temperature', unit: 'degC' },
      { ch: 1, kind: 'airlock_activity', unit: '1/min' },
    ],
    outputs: [
      { id: 0, kind: 'buzzer' },
      { id: 1, kind: 'led' },
    ],
  },
  mode: 'auto',
  outputs: [
    { id: 0, kind: 'buzzer', state: 'off' },
    { id: 1, kind: 'led', state: 'off' },
  ],
  rules: [
    { output: 0, ch: 0, trigger: 'outside', low: 17.5, high: 21.0125, hysteresis: 0.5, enabled: true },
  ],
  faults: [],
  reportIntervalS: 30,
  cmdSeq: 7,
};

export const backfill: Backfill = {
  v: 1,
  gatewayId: GW,
  nodeId: NODE,
  batchId: CMD_ID,
  dropped: 0,
  readings: [
    { seq: 1, ts: T0 - 60_000, rxTs: T0 - 59_900, mode: 'auto', channels: [telemetry.channels[0]!], outputs: [], faults: [] },
    { seq: 2, ts: T0 - 30_000, rxTs: T0 - 29_900, mode: 'auto', channels: [telemetry.channels[0]!], outputs: [], faults: [] },
  ],
};

export const nodeAck: CommandAck = {
  v: 1,
  origin: 'node',
  gatewayId: GW,
  nodeId: NODE,
  cmdId: CMD_ID,
  seq: 8,
  ts: T0 + 500,
  result: 'applied',
  reportedState: { mode: 'manual', outputs: state.outputs, rules: state.rules, faults: [] },
};
