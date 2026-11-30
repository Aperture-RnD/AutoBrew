/**
 * Cross-language contract check: the code tables in firmware/protocol/autobrew_protocol.h
 * must match the TypeScript catalog exactly (same names, same codes, same ranges), or the
 * gateway would translate binary frames into the wrong JSON.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_KINDS,
  COMMAND_TYPES,
  FAULTS,
  MAX_CHANNELS,
  MAX_OUTPUTS,
  MODES,
  ON_AIR_VALUE_SCALE,
  OUTPUT_KINDS,
  REJECT_REASONS,
  RETIRED_FAULT_BITS,
  RETIRED_OUTPUT_KIND_CODES,
  RETIRED_REJECT_REASON_CODES,
  RULE_TRIGGERS,
  UNITS,
  VALUE_ABS_MAX,
} from '../src/index.js';

const header = readFileSync(
  fileURLToPath(new URL('../../firmware/protocol/autobrew_protocol.h', import.meta.url)),
  'utf8',
);

/** Extracts the X(...) rows of `#define <table>(X) \ ...` as argument arrays. */
function table(name: string): string[][] {
  const start = header.indexOf(`#define ${name}(X)`);
  expect(start, `${name} not found`).toBeGreaterThanOrEqual(0);
  const rows: string[][] = [];
  const lines = header.slice(start).split('\n').slice(1);
  for (const line of lines) {
    const m = /^\s*X\((.*)\)\s*\\?\s*$/.exec(line);
    if (!m?.[1]) break;
    rows.push(m[1].split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1')));
  }
  return rows;
}

/** Maps rows to { wireName: code }. */
const codes = (rows: string[][]): Record<string, number> =>
  Object.fromEntries(rows.map((r) => [r[2] ?? '', Number(r[1])]));

describe('C header <-> TS catalog', () => {
  it('units match', () => {
    expect(codes(table('AB_UNIT_TABLE'))).toEqual(Object.fromEntries(Object.entries(UNITS).map(([k, v]) => [k, v.code])));
  });

  it('channel kinds match (code, unit, ten-thousandths range)', () => {
    const unitIdent = Object.fromEntries(table('AB_UNIT_TABLE').map((r) => [`AB_UNIT_${r[0] ?? ''}`, r[2]]));
    const rows = table('AB_CHANNEL_KIND_TABLE');
    expect(rows.length).toBe(Object.keys(CHANNEL_KINDS).length);
    for (const [, code, name, unit, lo, hi] of rows) {
      const spec = CHANNEL_KINDS[name as keyof typeof CHANNEL_KINDS];
      expect(spec, name).toBeDefined();
      expect(Number(code)).toBe(spec.code);
      expect(unitIdent[unit ?? '']).toBe(spec.unit);
      expect(Number(lo)).toBe(Math.round(spec.min * ON_AIR_VALUE_SCALE));
      expect(Number(hi)).toBe(Math.round(spec.max * ON_AIR_VALUE_SCALE));
      // Fixed-point values must fit int32.
      expect(Math.abs(spec.max * ON_AIR_VALUE_SCALE)).toBeLessThan(2 ** 31);
      expect(Math.abs(spec.min * ON_AIR_VALUE_SCALE)).toBeLessThan(2 ** 31);
      expect(Math.max(Math.abs(spec.min), Math.abs(spec.max))).toBeLessThanOrEqual(VALUE_ABS_MAX);
    }
  });

  it('rule triggers match and retired codes are never reused', () => {
    expect(codes(table('AB_TRIGGER_TABLE'))).toEqual(RULE_TRIGGERS);
    const outCodes: number[] = Object.values(OUTPUT_KINDS).map((k) => k.code);
    for (const c of RETIRED_OUTPUT_KIND_CODES) expect(outCodes).not.toContain(c);
    const faultBits: number[] = Object.values(FAULTS);
    for (const b of RETIRED_FAULT_BITS) expect(faultBits).not.toContain(b);
    const reasonCodes: number[] = Object.values(REJECT_REASONS);
    for (const c of RETIRED_REJECT_REASON_CODES) expect(reasonCodes).not.toContain(c);
  });

  it('value scale and magnitude bound match (0.0001 resolution, int32)', () => {
    expect(ON_AIR_VALUE_SCALE).toBe(10_000);
    expect(header).toMatch(new RegExp(`#define AB_VALUE_SCALE ${String(ON_AIR_VALUE_SCALE)}\\b`));
    expect(header).toMatch(new RegExp(`#define AB_VALUE_ABS_MAX_E4 ${String(VALUE_ABS_MAX * ON_AIR_VALUE_SCALE)}\\b`));
    expect(VALUE_ABS_MAX * ON_AIR_VALUE_SCALE).toBeLessThan(2 ** 31);
  });

  it('output kinds match (code, level support)', () => {
    const rows = table('AB_OUTPUT_KIND_TABLE');
    expect(rows.length).toBe(Object.keys(OUTPUT_KINDS).length);
    for (const [, code, name, lvl] of rows) {
      const spec = OUTPUT_KINDS[name as keyof typeof OUTPUT_KINDS];
      expect(spec, name).toBeDefined();
      expect(Number(code)).toBe(spec.code);
      expect(lvl === '1').toBe(spec.supportsLevel);
    }
  });

  it('modes, faults, command types and reject reasons match', () => {
    expect(codes(table('AB_MODE_TABLE'))).toEqual(MODES);
    expect(codes(table('AB_FAULT_TABLE'))).toEqual(FAULTS);
    expect(codes(table('AB_CMD_TYPE_TABLE'))).toEqual(COMMAND_TYPES);
    expect(codes(table('AB_REASON_TABLE'))).toEqual(REJECT_REASONS);
  });

  it('capacity limits match', () => {
    expect(header).toMatch(new RegExp(`#define AB_MAX_CHANNELS ${String(MAX_CHANNELS)}u`));
    expect(header).toMatch(new RegExp(`#define AB_MAX_OUTPUTS\\s+${String(MAX_OUTPUTS)}u`));
  });
});
