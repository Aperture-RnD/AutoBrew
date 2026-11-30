/**
 * Stream-level guarantees for EVERY scenario: valid messages pass the shared schemas and
 * ingest checks; deliberately invalid ones fail for exactly their intended reason;
 * downlink commands are well-formed (except tagged attacks); the stream is ordered and
 * deterministic; no credential-shaped strings leak into uplinks.
 */
import { Command } from '@autobrew/shared';
import { describe, expect, it } from 'vitest';
import { SCENARIO_NAMES, checkIngest, composeScenarios, encodePayload, getScenario, runScenario } from '../src/index.js';

describe.each(SCENARIO_NAMES)('scenario %s', (name) => {
  const run = runScenario(name, { seed: 1 });

  it('produces an ordered, non-trivial stream', () => {
    expect(run.events.length).toBeGreaterThan(10);
    for (let i = 1; i < run.events.length; i++) {
      expect(run.events[i]!.at).toBeGreaterThanOrEqual(run.events[i - 1]!.at);
      expect(run.events[i]!.index).toBe(i);
    }
  });

  it('valid uplinks pass the schemas and ingest; invalid ones fail for the intended reason', () => {
    for (const e of run.events.filter((x) => x.direction === 'uplink')) {
      const r = checkIngest(e, run.sim.bindings);
      if (e.valid) expect(r, `#${String(e.index)} ${e.topic}`).toMatchObject({ ok: true });
      else expect(r, `#${String(e.index)} ${e.tags.join(',')}`).toEqual(expect.objectContaining({ ok: false, reason: e.expect }));
    }
  });

  it('downlink commands are schema-valid unless they are a tagged attack', () => {
    for (const e of run.events.filter((x) => x.direction === 'downlink')) {
      const ok = Command.safeParse(e.payload).success;
      expect(ok, e.tags.join(',')).toBe(!e.tags.includes('cmd:invalid'));
    }
  });

  it('never puts a pairing passkey or claim code into an uplink', () => {
    const secrets = run.fleet.nodes.flatMap((n) => [n.spec.passkey, n.spec.claimCode]);
    for (const e of run.events.filter((x) => x.direction === 'uplink' && !x.tags.includes('spoof'))) {
      const text = encodePayload(e);
      for (const s of secrets) expect(text.includes(`"${s}"`)).toBe(false);
    }
  });

  it('is deterministic: same seed => identical stream, other seed => different data', () => {
    const again = runScenario(name, { seed: 1 });
    expect(JSON.stringify(again.events)).toBe(JSON.stringify(run.events));
    const other = runScenario(name, { seed: 2 });
    expect(JSON.stringify(other.events)).not.toBe(JSON.stringify(run.events));
  });
});

describe('composition', () => {
  it('composes timelines on one fleet', () => {
    const s = composeScenarios('outage-and-probe', 'both', getScenario('gateway-outage-backfill'), getScenario('sensor-disconnect-reconnect'));
    const run = runScenario(s, { seed: 3 });
    expect(run.events.some((e) => e.tags.includes('backfill'))).toBe(true);
    expect(run.events.some((e) => e.tags.includes('lwt'))).toBe(true);
    const faulted = run.events.some(
      (e) => e.valid && e.topic.endsWith('/telemetry') && JSON.stringify(e.payload).includes('"sensor_fault"'),
    );
    expect(faulted).toBe(true);
  });
});
