import { describe, expect, it } from 'vitest';
import { Backfill, CommandAck, GatewayStatus, MAX_BACKFILL_READINGS, State, Telemetry } from '../src/index.js';
import { CMD_ID, GW, NODE, T0, backfill, clone, nodeAck, state, telemetry } from './fixtures.js';

describe('Telemetry', () => {
  it('accepts a valid message', () => {
    expect(Telemetry.safeParse(telemetry).success).toBe(true);
  });

  it('rejects unknown top-level and nested fields', () => {
    expect(Telemetry.safeParse({ ...telemetry, extra: 1 }).success).toBe(false);
    const t = clone(telemetry) as unknown as { channels: Record<string, unknown>[] };
    t.channels[0]!['calibration'] = 1;
    expect(Telemetry.safeParse(t).success).toBe(false);
  });

  it('rejects a different wire version', () => {
    expect(Telemetry.safeParse({ ...telemetry, v: 2 }).success).toBe(false);
  });

  it('rejects values outside the kind range, NaN and Infinity', () => {
    for (const value of [151, -41, Number.NaN, Number.POSITIVE_INFINITY]) {
      const t = clone(telemetry);
      t.channels[0]!.value = value;
      expect(Telemetry.safeParse(t).success, String(value)).toBe(false);
    }
  });

  it('rejects a unit that does not match the kind', () => {
    const t = clone(telemetry) as unknown as { channels: { unit: string }[] };
    t.channels[0]!.unit = 'hPa';
    expect(Telemetry.safeParse(t).success).toBe(false);
  });

  it('enforces value/status consistency', () => {
    const okNull = clone(telemetry);
    okNull.channels[0]!.value = null;
    expect(Telemetry.safeParse(okNull).success).toBe(false);
    const faultWithValue = clone(telemetry);
    faultWithValue.channels[1]!.value = 3;
    expect(Telemetry.safeParse(faultWithValue).success).toBe(false);
  });

  it('rejects oversize and duplicate channel arrays', () => {
    const t = clone(telemetry);
    t.channels = Array.from({ length: 9 }, (_, ch) => ({ ch: ch % 8, kind: 'temperature', unit: 'degC', value: 20, status: 'ok' }) as const);
    expect(Telemetry.safeParse(t).success).toBe(false);
    const d = clone(telemetry);
    d.channels[1] = { ...d.channels[0]! };
    expect(Telemetry.safeParse(d).success).toBe(false);
  });

  it('rejects level on a non-dimmable output and level while off', () => {
    const t = clone(telemetry);
    t.outputs[0] = { id: 0, kind: 'buzzer', state: 'on', level: 50 };
    expect(Telemetry.safeParse(t).success).toBe(false);
    const o = clone(telemetry);
    o.outputs[1] = { id: 1, kind: 'led', state: 'off', level: 50 };
    expect(Telemetry.safeParse(o).success).toBe(false);
  });

  it('rejects pre-2024 (unsynced clock) timestamps and rxTs before ts', () => {
    expect(Telemetry.safeParse({ ...telemetry, ts: 1000, rxTs: 1100 }).success).toBe(false);
    expect(Telemetry.safeParse({ ...telemetry, rxTs: telemetry.ts - 1 }).success).toBe(false);
    expect(Telemetry.safeParse({ ...telemetry, rxTs: telemetry.ts + 70_000 }).success).toBe(false);
  });

  it('rejects IDs that could inject MQTT/DynamoDB syntax', () => {
    for (const nodeId of ['a/b', 'n-+', 'n-#1', 'N-UPPER', 'ab', 'x'.repeat(33), '-abc']) {
      expect(Telemetry.safeParse({ ...telemetry, nodeId }).success, nodeId).toBe(false);
    }
  });
});

describe('State', () => {
  it('accepts a valid snapshot', () => {
    expect(State.safeParse(state).success).toBe(true);
  });

  it('rejects outputs or rules that are not in caps', () => {
    const s = clone(state);
    s.outputs.push({ id: 3, kind: 'rgb_led', state: 'off' });
    expect(State.safeParse(s).success).toBe(false);
    const r = clone(state);
    r.rules[0]!.ch = 5;
    expect(State.safeParse(r).success).toBe(false);
  });

  it('rejects two rules for one output and a bad semver', () => {
    const s = clone(state);
    s.rules.push({ ...s.rules[0]! });
    expect(State.safeParse(s).success).toBe(false);
    expect(State.safeParse({ ...state, fw: 'v1' }).success).toBe(false);
  });
});

describe('Backfill', () => {
  it('accepts a valid batch', () => {
    expect(Backfill.safeParse(backfill).success).toBe(true);
  });

  it('rejects an empty or oversize batch', () => {
    expect(Backfill.safeParse({ ...backfill, readings: [] }).success).toBe(false);
    const many = Array.from({ length: MAX_BACKFILL_READINGS + 1 }, (_, i) => ({
      ...backfill.readings[0]!,
      seq: i,
      ts: T0 - 1_000_000 + i * 1000,
      rxTs: T0 - 1_000_000 + i * 1000,
    }));
    expect(Backfill.safeParse({ ...backfill, readings: many }).success).toBe(false);
  });

  it('rejects duplicate timestamps (would collide on TS# key)', () => {
    const b = clone(backfill);
    b.readings[1]!.ts = b.readings[0]!.ts;
    b.readings[1]!.rxTs = b.readings[0]!.rxTs;
    expect(Backfill.safeParse(b).success).toBe(false);
  });

  it('rejects unknown fields inside readings', () => {
    const b = clone(backfill) as unknown as { readings: Record<string, unknown>[] };
    b.readings[0]!['src'] = 'live';
    expect(Backfill.safeParse(b).success).toBe(false);
  });
});

describe('CommandAck', () => {
  it('accepts node and gateway acks', () => {
    expect(CommandAck.safeParse(nodeAck).success).toBe(true);
    const gwAck = { v: 1, origin: 'gateway', gatewayId: GW, nodeId: NODE, cmdId: CMD_ID, seq: 8, ts: T0, result: 'rejected', reason: 'node_unreachable' };
    expect(CommandAck.safeParse(gwAck).success).toBe(true);
  });

  it('requires reportedState on node acks and forbids it on gateway acks', () => {
    const { reportedState: _drop, ...noState } = nodeAck as Extract<CommandAck, { origin: 'node' }>;
    expect(CommandAck.safeParse(noState).success).toBe(false);
    const gwAck = { v: 1, origin: 'gateway', gatewayId: GW, nodeId: NODE, cmdId: CMD_ID, seq: 8, ts: T0, result: 'rejected', reason: 'expired', reportedState: (nodeAck as Extract<CommandAck, { origin: 'node' }>).reportedState };
    expect(CommandAck.safeParse(gwAck).success).toBe(false);
  });

  it('requires a reason iff rejected', () => {
    expect(CommandAck.safeParse({ ...nodeAck, result: 'rejected' }).success).toBe(false);
    expect(CommandAck.safeParse({ ...nodeAck, reason: 'replay' }).success).toBe(false);
    expect(CommandAck.safeParse({ ...nodeAck, result: 'rejected', reason: 'replay' }).success).toBe(true);
  });

  it('rejects a gateway pretending the command was applied', () => {
    const gwAck = { v: 1, origin: 'gateway', gatewayId: GW, nodeId: NODE, cmdId: CMD_ID, seq: 8, ts: T0, result: 'applied', reason: 'expired' };
    expect(CommandAck.safeParse(gwAck).success).toBe(false);
  });
});

describe('GatewayStatus', () => {
  it('accepts an LWT payload and rejects extras', () => {
    expect(GatewayStatus.safeParse({ v: 1, gatewayId: GW, online: false }).success).toBe(true);
    expect(GatewayStatus.safeParse({ v: 1, gatewayId: GW, online: true, ip: '10.0.0.1' }).success).toBe(false);
  });
});
