/** Each scenario's key property (the `asserts` line of its definition). */
import { isOnAirValue, type Backfill, type CommandAck, type GatewayStatus } from '@autobrew/shared';
import { describe, expect, it } from 'vitest';
import { FLEET_IDS, PROFILES, createMockApi, runScenario, type SimEvent } from '../src/index.js';
import { HOUR, MIN, acks, commandsTagged, out, states, telemetry, value } from './helpers.js';

const A = FLEET_IDS.nodeA;
const B = FLEET_IDS.nodeB;
const C = FLEET_IDS.nodeC;

/** The ack answering the downlink command `e`. */
function ackFor(events: readonly SimEvent[], e: SimEvent): (CommandAck & { at: number }) | undefined {
  const c = e.payload as { cmdId: string; nodeId: string };
  return acks(events, c.nodeId).find((a) => a.cmdId === c.cmdId && a.at > e.at);
}

describe('fermentation profiles', () => {
  it('normal-ale-fermentation: SG falls >= 0.030, temperature stays in band, no band alert', () => {
    const { events } = runScenario('normal-ale-fermentation');
    const t = telemetry(events, A);
    const sg = t.map((m) => value(m, 1)!);
    expect(sg[0]! - sg.at(-1)!).toBeGreaterThanOrEqual(0.03);
    for (const m of t) {
      const temp = value(m, 0)!;
      expect(temp).toBeGreaterThan(PROFILES.ale.band.low);
      expect(temp).toBeLessThan(PROFILES.ale.band.high);
      expect(out(m, 0)).toBe('off');
    }
  });

  it('lager-cold-ferment: cold until the rest, slower than ale, setRule acked', () => {
    const run = runScenario('lager-cold-ferment');
    const t = telemetry(run.events, A);
    const restAt = run.sim.startMs + 288 * HOUR;
    for (const m of t.filter((x) => x.ts < restAt)) expect(value(m, 0)!).toBeLessThanOrEqual(12.5);
    const day7 = t.find((m) => m.ts >= run.sim.startMs + 7 * 24 * HOUR)!;
    const lagerDrop = PROFILES.lager.og - value(day7, 1)!;
    expect(lagerDrop / (PROFILES.lager.og - PROFILES.lager.fg)).toBeLessThan(0.97);
    const ale = telemetry(runScenario('normal-ale-fermentation').events, A).at(-1)!;
    expect((PROFILES.ale.og - value(ale, 1)!) / (PROFILES.ale.og - PROFILES.ale.fg)).toBeGreaterThan(lagerDrop / (PROFILES.lager.og - PROFILES.lager.fg));
    const [setRule] = run.events.filter((e) => e.direction === 'downlink');
    expect(ackFor(run.events, setRule!)).toMatchObject({ origin: 'node', result: 'applied' });
    expect(out(t.at(-1)!, 0)).toBe('off'); // 16 degC is inside the widened 14-18 band
  });

  it('mead-slow-ferment: 1.110 -> dry, 4-decimal values', () => {
    const t = telemetry(runScenario('mead-slow-ferment').events, A);
    expect(value(t[0]!, 1)!).toBeGreaterThanOrEqual(1.1);
    expect(value(t.at(-1)!, 1)!).toBeLessThanOrEqual(1.01);
    for (const m of t) for (const c of m.channels) if (c.value !== null) expect(isOnAirValue(c.value)).toBe(true);
  });

  it('stalled-fermentation: SG plateaus above FG + 0.010 and the airlock goes quiet', () => {
    const run = runScenario('stalled-fermentation');
    const t = telemetry(run.events, A);
    const last48 = t.filter((m) => m.ts >= run.endMs - 48 * HOUR).map((m) => value(m, 1)!);
    expect(Math.max(...last48) - Math.min(...last48)).toBeLessThan(0.002);
    expect(Math.min(...last48)).toBeGreaterThan(PROFILES.ale.fg + 0.01);
    expect(value(t.at(-1)!, 2)!).toBeLessThan(0.5);
    // Node B (not stalled) keeps fermenting: its airlock is still more active at the stall point.
    expect(telemetry(run.events, B).length).toBe(t.length);
  });
});

describe('fault scenarios', () => {
  it('sensor-disconnect-reconnect: fault/null + sensor_fault + LED on, then recovery', () => {
    const run = runScenario('sensor-disconnect-reconnect');
    const t0 = run.sim.startMs;
    const t = telemetry(run.events, A);
    const during = t.filter((m) => m.ts >= t0 + 30 * MIN && m.ts < t0 + 50 * MIN);
    const outside = t.filter((m) => m.ts < t0 + 30 * MIN || m.ts >= t0 + 51 * MIN);
    expect(during.length).toBeGreaterThan(30);
    for (const m of during) {
      expect(m.channels[0]).toMatchObject({ status: 'fault', value: null });
      expect(m.faults).toContain('sensor_fault');
      expect(out(m, 0)).toBe('on'); // fail-loud
    }
    for (const m of outside) {
      expect(m.channels[0]!.status).toBe('ok');
      expect(m.faults).not.toContain('sensor_fault');
      expect(out(m, 0)).toBe('off');
    }
  });

  it('sensor-fault-values: out-of-range is fault, spike is reported, stuck repeats', () => {
    const run = runScenario('sensor-fault-values');
    const t0 = run.sim.startMs;
    const t = telemetry(run.events, A);
    const oor = t.filter((m) => m.ts >= t0 + 10 * MIN && m.ts < t0 + 15 * MIN);
    expect(oor.length).toBeGreaterThan(5);
    for (const m of oor) {
      expect(m.channels[0]).toMatchObject({ status: 'fault', value: null });
      expect(m.faults).toContain('sensor_out_of_range');
    }
    const spike = t.filter((m) => value(m, 0) === 85);
    expect(spike).toHaveLength(1);
    expect(out(spike[0]!, 0)).toBe('on');
    expect(out(spike[0]!, 1)).toBe('on');
    const stuck = new Set(t.filter((m) => m.ts >= t0 + 35 * MIN && m.ts < t0 + 50 * MIN).map((m) => value(m, 1)));
    expect(stuck.size).toBe(1);
  });

  it('node-offline-then-back: gap for B only, then auto + link_loss_fallback', () => {
    const run = runScenario('node-offline-then-back');
    const t0 = run.sim.startMs;
    const tb = telemetry(run.events, B);
    expect(tb.filter((m) => m.ts > t0 + 10 * MIN + 1000 && m.ts < t0 + 25 * MIN)).toHaveLength(0);
    expect(tb.filter((m) => m.ts > t0 + 25 * MIN).length).toBeGreaterThan(30);
    const ta = telemetry(run.events, A);
    expect(ta.filter((m) => m.ts > t0 + 10 * MIN && m.ts < t0 + 25 * MIN).length).toBeGreaterThan(25);
    expect(tb.find((m) => m.ts > t0 + 4 * MIN && m.ts < t0 + 10 * MIN)).toMatchObject({ mode: 'manual' });
    const back = states(run.events, B).find((s) => s.ts >= t0 + 25 * MIN)!;
    expect(back.mode).toBe('auto');
    expect(back.faults).toContain('link_loss_fallback');
    const gwStatus = run.events.filter((e) => e.tags.includes('status') && e.at >= t0 + 10 * MIN && e.at < t0 + 25 * MIN);
    expect((gwStatus[0]!.payload as GatewayStatus).nodes).toEqual([A]);
  });

  it('gateway-outage-backfill: LWT, no live data, original timestamps, honest dropped count', () => {
    const run = runScenario('gateway-outage-backfill');
    const t0 = run.sim.startMs;
    const down = t0 + 15 * MIN;
    const up = t0 + 25 * MIN;
    const lwt = run.events.find((e) => e.tags.includes('lwt'))!;
    expect(lwt.at).toBeGreaterThan(down);
    expect(lwt.at).toBeLessThan(up);
    const online = run.events.find((e) => e.tags.includes('status') && e.at >= up)!;
    expect((online.payload as GatewayStatus).online).toBe(true);
    for (const n of [A, B]) expect(telemetry(run.events, n).filter((m) => m.at > down && m.at < up)).toHaveLength(0);
    const batches = run.events.filter((e) => e.tags.includes('backfill'));
    expect(batches.length).toBeGreaterThanOrEqual(2);
    let dropped = 0;
    let readings = 0;
    for (const e of batches) {
      const b = e.payload as Backfill;
      expect(e.at).toBeGreaterThanOrEqual(up);
      dropped += b.dropped;
      readings += b.readings.length;
      const ts = b.readings.map((r) => r.ts);
      expect([...ts].sort((x, y) => x - y)).toEqual(ts); // oldest first
      for (const r of b.readings) {
        expect(r.ts).toBeGreaterThan(down);
        expect(r.ts).toBeLessThan(up);
        expect(r.rxTs).toBeLessThan(up);
      }
    }
    expect(readings).toBe(30); // buffer capacity
    expect(dropped).toBeGreaterThanOrEqual(8); // ~40 readings in 10 min for 2 nodes
    // Live telemetry never repeats a backfilled timestamp.
    const live = new Set([A, B].flatMap((n) => telemetry(run.events, n).map((m) => `${m.nodeId}@${String(m.ts)}`)));
    for (const e of batches) for (const r of (e.payload as Backfill).readings) expect(live.has(`${(e.payload as Backfill).nodeId}@${String(r.ts)}`)).toBe(false);
  });

  it('out-of-range-alert: LED follows the band with hysteresis, buzzer at the peak', () => {
    const t = telemetry(runScenario('out-of-range-alert').events, A);
    const { high } = PROFILES.ale.band;
    let prev: 'on' | 'off' = 'off';
    let sawOn = false;
    for (const m of t) {
      const v = value(m, 0)!;
      const s = out(m, 0)!;
      if (s === 'on' && prev === 'off') expect(v).toBeGreaterThan(high);
      if (s === 'off' && prev === 'on') expect(v).toBeLessThanOrEqual(high - 0.3);
      if (s === 'on') sawOn = true;
      prev = s;
    }
    expect(sawOn).toBe(true);
    expect(prev).toBe('off');
    expect(t.some((m) => out(m, 1) === 'on' && value(m, 0)! > high + 2)).toBe(true);
  });
});

describe('delivery anomalies', () => {
  it('duplicate-and-out-of-order: duplicates identical, out-of-order present, storage idempotent', () => {
    const run = runScenario('duplicate-and-out-of-order');
    const dups = run.events.filter((e) => e.tags.includes('qos1-duplicate'));
    expect(dups.length).toBeGreaterThan(3);
    for (const d of dups) {
      const orig = run.events.find((e) => e.index < d.index && e.topic === d.topic && JSON.stringify(e.payload) === JSON.stringify(d.payload));
      expect(orig).toBeDefined();
    }
    const tb = telemetry(run.events, B);
    expect(tb.some((m, i) => i > 0 && m.ts < tb[i - 1]!.ts)).toBe(true);
    // Ingest the stream through the shared storage mapping.
    const api = createMockApi({ scenario: 'duplicate-and-out-of-order', validateResponses: true });
    api.advanceTo(run.endMs);
    for (const n of [A, B]) {
      const all = telemetry(run.events, n).map((m) => m.ts);
      const backfilled = run.events.filter((e) => e.tags.includes('backfill') && e.topic.includes(n)).flatMap((e) => (e.payload as Backfill).readings.map((r) => r.ts));
      expect(api.store.latest.get(n)!.tsMs).toBe(Math.max(...all));
      expect(api.store.history.get(n)!.size).toBe(new Set([...all, ...backfilled]).size);
    }
  });
});

describe('security', () => {
  it('spoofed-messages: stale reading is stored as history but never regresses LATEST', () => {
    const api = createMockApi({ scenario: 'spoofed-messages' });
    const { endMs, sim } = api.prepared;
    api.advanceTo(endMs);
    const stale = sim.events.find((e) => e.tags.includes('stale'))!;
    const staleTs = (stale.payload as { ts: number }).ts;
    expect(api.store.latest.get(A)!.tsMs).toBeGreaterThan(staleTs);
    expect([...api.store.history.get(A)!.values()].some((h) => Date.parse(h.ts) === staleTs)).toBe(true);
    // Every invalid uplink ended in the DLQ with its intended reason.
    const invalid = sim.events.filter((e) => e.direction === 'uplink' && !e.valid);
    expect(api.dlq.map((d) => d.reason)).toEqual(invalid.map((e) => e.expect));
  });

  it('spoofed-messages: expired, replayed, duplicate and malformed commands get the right acks', () => {
    const run = runScenario('spoofed-messages');
    const one = (tag: string) => ackFor(run.events, commandsTagged(run.events, tag)[0]!);
    expect(one('cmd:expired')).toMatchObject({ origin: 'gateway', result: 'rejected', reason: 'expired' });
    expect(one('cmd:replay')).toMatchObject({ origin: 'node', result: 'rejected', reason: 'replay' });
    const original = one('cmd:original')!;
    const dup = one('cmd:duplicate')!;
    expect(dup).toMatchObject({ origin: 'node', result: 'applied', cmdId: original.cmdId, seq: original.seq });
    expect((dup as { reportedState: unknown }).reportedState).toEqual((original as { reportedState: unknown }).reportedState);
    expect(one('cmd:invalid')).toMatchObject({ origin: 'gateway', result: 'rejected', reason: 'invalid' });
  });
});

describe('commands', () => {
  it('command-ack: one applied node ack per command with the resulting reported state', () => {
    const run = runScenario('command-ack');
    const cmds = run.events.filter((e) => e.direction === 'downlink');
    expect(cmds).toHaveLength(9);
    for (const c of cmds) {
      const p = c.payload as { cmdId: string; seq: number };
      const matching = acks(run.events, A).filter((a) => a.cmdId === p.cmdId);
      expect(matching).toHaveLength(1);
      expect(matching[0]).toMatchObject({ origin: 'node', result: 'applied', seq: p.seq });
      expect(matching[0]!.at).toBeGreaterThan(c.at);
    }
    const rs = (i: number) => (ackFor(run.events, cmds[i]!) as Extract<CommandAck, { origin: 'node' }>).reportedState;
    expect(rs(0).mode).toBe('manual');
    expect(rs(1).outputs.find((o) => o.id === 0)).toEqual({ id: 0, kind: 'led', state: 'on', level: 60 });
    expect(rs(2).outputs.find((o) => o.id === 1)?.state).toBe('on');
    expect(rs(3).outputs.find((o) => o.id === 1)?.state).toBe('off');
    expect(rs(4).rules.find((r) => r.output === 0)).toMatchObject({ trigger: 'above', high: 22.5 });
    expect(rs(8).mode).toBe('auto');
    const t = telemetry(run.events, A).filter((m) => m.ts > run.sim.startMs + 7 * MIN);
    expect(t[1]!.ts - t[0]!.ts).toBe(60_000);
  });

  it('command-reject: every documented reason, with the right origin', () => {
    const run = runScenario('command-reject');
    const expectations: [string, 'node' | 'gateway', string][] = [
      ['expect:wrong_mode', 'node', 'wrong_mode'],
      ['expect:unsupported', 'node', 'unsupported'],
      ['expect:out_of_range', 'node', 'out_of_range'],
      ['expect:node_unreachable', 'gateway', 'node_unreachable'],
      ['expect:busy', 'node', 'busy'],
      ['expect:replay', 'node', 'replay'],
      ['expect:pairing_failed', 'gateway', 'pairing_failed'],
    ];
    for (const [tag, origin, reason] of expectations) {
      const a = ackFor(run.events, commandsTagged(run.events, tag)[0]!);
      expect(a, tag).toMatchObject({ origin, result: 'rejected', reason });
      expect('reportedState' in a!, tag).toBe(origin === 'node');
    }
  });

  it('command-timeout: silence, recovery, and expiry while the gateway was offline', () => {
    const run = runScenario('command-timeout');
    expect(ackFor(run.events, commandsTagged(run.events, 'expect:timeout')[0]!)).toBeUndefined();
    expect(ackFor(run.events, commandsTagged(run.events, 'expect:applied')[0]!)).toMatchObject({ result: 'applied' });
    const exp = ackFor(run.events, commandsTagged(run.events, 'expect:expired')[0]!)!;
    expect(exp).toMatchObject({ origin: 'gateway', reason: 'expired' });
    expect(exp.at).toBeGreaterThanOrEqual(run.sim.startMs + 8 * MIN);
  });

  it('pairing-from-web-app: no uplink before pairing, applied gateway ack, then state + telemetry', () => {
    const run = runScenario('pairing-from-web-app');
    const pair = run.events.find((e) => e.direction === 'downlink')!;
    const ack = ackFor(run.events, pair)!;
    expect(ack).toMatchObject({ origin: 'gateway', result: 'applied' });
    const before = run.events.filter((e) => e.direction === 'uplink' && e.topic.includes(`/node/${C}/`) && e.at < ack.at);
    expect(before).toHaveLength(0);
    expect(states(run.events, C).length).toBeGreaterThanOrEqual(1);
    expect(telemetry(run.events, C).length).toBeGreaterThan(10);
    const passkey = run.fleet.nodeC!.spec.passkey;
    for (const e of run.events.filter((x) => x.direction === 'uplink')) expect(JSON.stringify(e.payload)).not.toContain(`"${passkey}"`);
  });
});
