/**
 * Monitor-only contract revision (ADR-0007), 0.0001 resolution (ADR-0002 rev. 2) and
 * UI-initiated pairing (ADR-0006 rev. 2).
 *
 * The rule vectors are parsed from firmware/protocol/test/test_protocol.c, where the same
 * table drives the C ab_rule_eval() tests: TS and C rule semantics are proven identical.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Channel,
  Command,
  CommandAck,
  CommandParams,
  CommandRequest,
  CommandStatus,
  OUTPUT_KINDS,
  Output,
  RedactedCommandParams,
  Rule,
  commandTtlS,
  computeOutputs,
  evaluateRule,
  fromOnAir,
  isGatewayCommand,
  isOnAirValue,
  quantize,
  redactCommandParams,
  toOnAir,
  type Rule as RuleT,
} from '../src/index.js';
import { CMD_ID, GW, NODE, T0, state } from './fixtures.js';

const cSource = readFileSync(
  fileURLToPath(new URL('../../firmware/protocol/test/test_protocol.c', import.meta.url)),
  'utf8',
);

interface Vector {
  line: string;
  rule: RuleT;
  channel: { status: 'ok' | 'fault'; value: number | null } | undefined;
  current: 'on' | 'off';
  expected: 'on' | 'off';
}

/** Parses `RV(trigger, low, high, h, enabled, status, value, current, expected),` rows. */
function vectors(): Vector[] {
  const out: Vector[] = [];
  for (const line of cSource.split('\n')) {
    const m = /^\s*RV\(([^)]*)\),\s*$/.exec(line);
    if (!m?.[1]) continue;
    const [trig, lo, hi, h, en, st, v, cur, exp] = m[1].split(',').map((s) => s.trim());
    const trigger = (trig ?? '').toLowerCase() as RuleT['trigger'];
    out.push({
      line: line.trim(),
      rule: {
        output: 0,
        ch: 0,
        trigger,
        low: trigger === 'above' ? null : fromOnAir(Number(lo)),
        high: trigger === 'below' ? null : fromOnAir(Number(hi)),
        hysteresis: fromOnAir(Number(h)),
        enabled: en === '1',
      },
      channel: st === 'NONE' ? undefined : st === 'FAULT' ? { status: 'fault', value: null } : { status: 'ok', value: fromOnAir(Number(v)) },
      current: (cur ?? '').toLowerCase() as 'on' | 'off',
      expected: (exp ?? '').toLowerCase() as 'on' | 'off',
    });
  }
  return out;
}

describe('alert rules (ADR-0007)', () => {
  const vs = vectors();

  it('parses the shared C vector table', () => {
    expect(vs.length).toBeGreaterThanOrEqual(20);
  });

  it('every vector rule is schema-valid', () => {
    for (const v of vs) expect(Rule.safeParse(v.rule).success, v.line).toBe(true);
  });

  it('evaluateRule matches the C ab_rule_eval vectors', () => {
    for (const v of vs) expect(evaluateRule(v.rule, v.channel, v.current), v.line).toBe(v.expected);
  });

  it('requires exactly the thresholds a trigger uses and a non-empty clear band', () => {
    const base = { output: 0, ch: 0, hysteresis: 0.5, enabled: true };
    expect(Rule.safeParse({ ...base, trigger: 'above', low: null, high: 20 }).success).toBe(true);
    expect(Rule.safeParse({ ...base, trigger: 'above', low: 10, high: 20 }).success).toBe(false);
    expect(Rule.safeParse({ ...base, trigger: 'below', low: 10, high: null }).success).toBe(true);
    expect(Rule.safeParse({ ...base, trigger: 'below', low: null, high: null }).success).toBe(false);
    expect(Rule.safeParse({ ...base, trigger: 'outside', low: 10, high: 11.0001 }).success).toBe(true);
    expect(Rule.safeParse({ ...base, trigger: 'outside', low: 10, high: 11 }).success).toBe(false); // span == 2h
    expect(Rule.safeParse({ ...base, trigger: 'outside', low: 10, high: 10.5 }).success).toBe(false);
    expect(Rule.safeParse({ ...base, trigger: 'outside', low: null, high: 20 }).success).toBe(false);
  });

  it('rejects the retired actuator fields and kinds', () => {
    const r = { output: 0, ch: 0, trigger: 'above', low: null, high: 20, hysteresis: 0.5, enabled: true };
    expect(Rule.safeParse({ ...r, minOffS: 300 }).success).toBe(false);
    expect(Rule.safeParse({ ...r, direction: 'lower' }).success).toBe(false);
    for (const kind of ['heater', 'cooler', 'relay', 'fan', 'pump', 'valve', 'generic']) {
      expect(Output.safeParse({ id: 0, kind, state: 'on' }).success, kind).toBe(false);
    }
    expect(Object.keys(OUTPUT_KINDS).sort()).toEqual(['buzzer', 'display', 'led', 'rgb_led']);
  });

  it('computeOutputs: auto follows rules (fail-loud), manual holds', () => {
    const channels = [{ ch: 0, kind: 'temperature', unit: 'degC', value: 25, status: 'ok' }] as const;
    const auto = computeOutputs('auto', state.caps, state.rules, [...channels], state.outputs);
    expect(auto.find((o) => o.id === 0)?.state).toBe('on'); // 25 > high 21.0125
    expect(auto.find((o) => o.id === 1)?.state).toBe('off'); // no rule
    const fault = computeOutputs('auto', state.caps, state.rules, [{ ch: 0, kind: 'temperature', unit: 'degC', value: null, status: 'fault' }], state.outputs);
    expect(fault.find((o) => o.id === 0)?.state).toBe('on');
    const held = [{ id: 0, kind: 'buzzer', state: 'off' }, { id: 1, kind: 'led', state: 'on', level: 30 }] as const;
    expect(computeOutputs('manual', state.caps, state.rules, [...channels], [...held])).toEqual(held);
  });
});

describe('0.0001 resolution (ADR-0002 rev. 2)', () => {
  it('accepts 4 decimals and rejects 5', () => {
    const sg = (value: number) => ({ ch: 0, kind: 'specific_gravity', unit: 'SG', value, status: 'ok' });
    expect(Channel.safeParse(sg(1.0123)).success).toBe(true);
    expect(Channel.safeParse(sg(1.01234)).success).toBe(false);
    expect(Channel.safeParse(sg(0.9499)).success).toBe(false);
    expect(isOnAirValue(19.5625)).toBe(true);
    expect(isOnAirValue(0.1 + 0.2)).toBe(true); // float noise is tolerated
    expect(isOnAirValue(200_000.0001)).toBe(false);
  });

  it('round-trips through the on-air encoding exactly', () => {
    for (const v of [1.0123, -40, 150, 19.5625, 0.0001, -0.0001, 200_000, -200_000]) {
      expect(fromOnAir(toOnAir(v))).toBe(v);
    }
    expect(toOnAir(200_000)).toBeLessThan(2 ** 31);
    expect(() => toOnAir(1.00001)).toThrow();
    expect(quantize(1.012345)).toBe(1.0123);
    expect(quantize(20.00005)).toBe(20.0001);
  });

  it('light at 200 000 lx still fits; generic shrank to +-200 000', () => {
    const ch = (kind: string, unit: string, value: number) => Channel.safeParse({ ch: 0, kind, unit, value, status: 'ok' }).success;
    expect(ch('light', 'lx', 200_000)).toBe(true);
    expect(ch('generic', '1', 200_000)).toBe(true);
    expect(ch('generic', '1', 200_001)).toBe(false);
  });
});

describe('UI-initiated pairing (ADR-0006 rev. 2)', () => {
  // Passkeys are generated at runtime: no realistic secret-looking literals in the repo.
  const passkey = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  const params = { type: 'startPairing', passkey, windowS: 120 } as const;
  const env = { v: 1, cmdId: CMD_ID, nodeId: NODE, seq: 9, issuedAt: T0 } as const;

  it('validates the startPairing command and its passkey', () => {
    expect(CommandParams.safeParse(params).success).toBe(true);
    expect(CommandParams.safeParse({ ...params, passkey: '12345' }).success).toBe(false);
    expect(CommandParams.safeParse({ ...params, passkey: 'abcdef' }).success).toBe(false);
    expect(CommandParams.safeParse({ ...params, windowS: 10 }).success).toBe(false);
    expect(CommandParams.safeParse({ ...params, windowS: 600 }).success).toBe(false);
    expect(CommandRequest.safeParse({ command: params }).success).toBe(true);
  });

  it('requires the MQTT TTL to cover the pairing window', () => {
    expect(Command.safeParse({ ...env, ...params, expiresAt: T0 + 150_000 }).success).toBe(true);
    expect(Command.safeParse({ ...env, ...params, expiresAt: T0 + 60_000 }).success).toBe(false);
    expect(commandTtlS(params)).toBe(150);
    expect(commandTtlS({ ...params, windowS: 240 }, 30)).toBe(270);
    expect(commandTtlS({ type: 'requestState' })).toBe(30);
  });

  it('never stores or returns the passkey', () => {
    const redacted = redactCommandParams(params);
    expect(redacted).toEqual({ type: 'startPairing', windowS: 120 });
    expect(JSON.stringify(redacted)).not.toContain(passkey);
    expect(RedactedCommandParams.safeParse(params).success).toBe(false); // passkey is an unknown field
    const status = {
      cmdId: CMD_ID, nodeId: NODE, type: 'startPairing', command: params, status: 'pending', reason: null,
      origin: null, createdAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 150_000).toISOString(),
      ackedAt: null, reportedState: null,
    };
    expect(CommandStatus.safeParse(status).success).toBe(false);
    expect(CommandStatus.safeParse({ ...status, command: redacted }).success).toBe(true);
  });

  it('is gateway-executed and acked by the gateway', () => {
    expect(isGatewayCommand('startPairing')).toBe(true);
    expect(isGatewayCommand('setOutput')).toBe(false);
    const ack = { v: 1, origin: 'gateway', gatewayId: GW, nodeId: NODE, cmdId: CMD_ID, seq: 9, ts: T0 + 30_000 };
    expect(CommandAck.safeParse({ ...ack, result: 'applied' }).success).toBe(true);
    expect(CommandAck.safeParse({ ...ack, result: 'rejected', reason: 'pairing_failed' }).success).toBe(true);
    expect(CommandAck.safeParse({ ...ack, result: 'rejected' }).success).toBe(false);
    expect(CommandAck.safeParse({ ...ack, result: 'rejected', reason: 'wrong_mode' }).success).toBe(false);
    expect(CommandAck.safeParse({ ...ack, result: 'applied', reason: 'busy' }).success).toBe(false);
  });
});
