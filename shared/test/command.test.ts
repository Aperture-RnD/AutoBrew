import { describe, expect, it } from 'vitest';
import {
  COMMAND_TTL_MAX_S,
  Command,
  CommandParams,
  CommandRequest,
  checkCommandFreshness,
  checkRuleAgainstCaps,
} from '../src/index.js';
import { CMD_ID, NODE, T0, state } from './fixtures.js';

const env = { v: 1, cmdId: CMD_ID, nodeId: NODE, seq: 8, issuedAt: T0, expiresAt: T0 + 30_000 } as const;
const rule = { output: 0, ch: 0, trigger: 'above', low: null, high: 18.25, hysteresis: 0.5, enabled: true } as const;

describe('Command', () => {
  it('accepts every allowlisted type', () => {
    const variants = [
      { type: 'setMode', mode: 'manual' },
      { type: 'setOutput', output: 1, state: 'on', level: 80 },
      { type: 'setOutput', output: 0, state: 'off' },
      { type: 'setRule', rule },
      { type: 'setReportInterval', intervalS: 60 },
      { type: 'identify', durationS: 10 },
      { type: 'requestState' },
    ];
    for (const v of variants) expect(Command.safeParse({ ...env, ...v }).success, v.type).toBe(true);
  });

  it('rejects unknown types and unknown fields', () => {
    expect(Command.safeParse({ ...env, type: 'reboot' }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'setMode', mode: 'auto', force: true }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'setRule', rule: { ...rule, pid: 1 } }).success).toBe(false);
  });

  it('rejects out-of-range parameters', () => {
    expect(Command.safeParse({ ...env, type: 'setOutput', output: 4, state: 'on' }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'setOutput', output: 0, state: 'on', level: 101 }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'setOutput', output: 0, state: 'off', level: 10 }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'setReportInterval', intervalS: 1 }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'setRule', rule: { ...rule, hysteresis: 0 } }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'setMode', mode: 'auto', seq: 0 }).success).toBe(false);
  });

  it('enforces the TTL window', () => {
    expect(Command.safeParse({ ...env, type: 'requestState', expiresAt: T0 + 1000 }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'requestState', expiresAt: T0 + (COMMAND_TTL_MAX_S + 1) * 1000 }).success).toBe(false);
    expect(Command.safeParse({ ...env, type: 'requestState', expiresAt: T0 - 1 }).success).toBe(false);
  });

  it('detects expired and future-dated commands', () => {
    expect(checkCommandFreshness(env, T0 + 1000)).toEqual({ ok: true, remainingMs: 29_000 });
    expect(checkCommandFreshness(env, T0 + 30_000)).toEqual({ ok: false, reason: 'expired' });
    expect(checkCommandFreshness(env, T0 + 999_999)).toEqual({ ok: false, reason: 'expired' });
    expect(checkCommandFreshness(env, T0 - 10_000)).toEqual({ ok: false, reason: 'not_yet_valid' });
    expect(checkCommandFreshness(env, T0 - 1_000).ok).toBe(true); // within clock-skew allowance
  });
});

describe('CommandRequest (API)', () => {
  it('does not let clients set server-assigned envelope fields', () => {
    expect(CommandRequest.safeParse({ command: { type: 'setMode', mode: 'auto' } }).success).toBe(true);
    expect(CommandRequest.safeParse({ command: { type: 'setMode', mode: 'auto', seq: 9 } }).success).toBe(false);
    expect(CommandRequest.safeParse({ command: { type: 'setMode', mode: 'auto' }, cmdId: CMD_ID }).success).toBe(false);
    expect(CommandRequest.safeParse({ command: { type: 'setMode', mode: 'auto' }, ttlS: 3600 }).success).toBe(false);
  });

  it('CommandParams rejects a missing discriminator', () => {
    expect(CommandParams.safeParse({ mode: 'auto' }).success).toBe(false);
  });
});

describe('checkRuleAgainstCaps', () => {
  it('accepts a rule that fits the node', () => {
    expect(checkRuleAgainstCaps(rule, state.caps)).toEqual([]);
  });

  it('flags unknown channel/output and thresholds outside the channel kind range', () => {
    expect(checkRuleAgainstCaps({ ...rule, ch: 6 }, state.caps).map((i) => i.path[0])).toContain('ch');
    expect(checkRuleAgainstCaps({ ...rule, output: 3 }, state.caps).map((i) => i.path[0])).toContain('output');
    expect(checkRuleAgainstCaps({ ...rule, high: 500 }, state.caps).map((i) => i.path[0])).toContain('high');
  });
});
