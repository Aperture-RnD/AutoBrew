/**
 * The built-in scenario library. Each scenario documents what happens and the key
 * property `test/scenarios.test.ts` asserts. Offsets are relative to the simulation start.
 */
import { nodeTopic, type CommandParams, type Telemetry } from '@autobrew/shared';
import type { RejectionReason } from '../events.js';
import { FLEET_IDS } from '../fleet.js';
import type { Scenario, ScenarioContext } from './index.js';

const S = 1_000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/* ---------------------------------- fermentation ---------------------------------- */

const normalAle: Scenario = {
  name: 'normal-ale-fermentation',
  title: 'Normal ale fermentation (7 days)',
  description:
    'Two ale batches (A freshly pitched, B 36 h in) ferment normally at 19 degC for a week: lag, ' +
    'vigorous activity with a small exotherm, then conditioning. Readings every 15 min.',
  asserts: 'every message is schema-valid; SG falls by >= 0.030 on node A; temperature stays inside the style band (no band alert).',
  durationMs: 7 * DAY,
  fleet: { profileA: 'ale', reportIntervalS: 900, pitchedHoursAgoA: 0, pitchedHoursAgoB: 36 },
  build: () => undefined,
};

const lager: Scenario = {
  name: 'lager-cold-ferment',
  title: 'Lager cold ferment with diacetyl rest (14 days)',
  description:
    'Two lagers at 10 degC ferment slowly. On day 12 the brewer raises node A to 16 degC for a diacetyl ' +
    'rest and first widens its alert band with a setRule command (acked by the node).',
  asserts: 'node A stays <= 12.5 degC before the rest; attenuation is slower than an ale; the setRule command is acked applied.',
  durationMs: 14 * DAY,
  fleet: { profileA: 'lager', reportIntervalS: 1800, pitchedHoursAgoA: 0, pitchedHoursAgoB: 48, curveA: { restAtH: 288, restTempC: 16 } },
  build: ({ sim, at }) => {
    at(288 * HOUR - 10 * MIN, () => {
      sim.publishCommand(FLEET_IDS.nodeA, {
        type: 'setRule',
        rule: { output: 0, ch: 0, trigger: 'outside', low: 14, high: 18, hysteresis: 0.3, enabled: true },
      }, { note: 'diacetyl rest: widen alert band' });
    });
  },
};

const mead: Scenario = {
  name: 'mead-slow-ferment',
  title: 'Mead slow ferment (30 days)',
  description: 'Two traditional meads (OG 1.110) ferment dry over a month with low airlock activity. Hourly readings.',
  asserts: 'node A SG starts >= 1.100 and ends <= 1.010; every SG value has <= 4 decimals.',
  durationMs: 30 * DAY,
  fleet: { profileA: 'mead', reportIntervalS: 3600, pitchedHoursAgoA: 0, pitchedHoursAgoB: 120 },
  build: () => undefined,
};

const stalled: Scenario = {
  name: 'stalled-fermentation',
  title: 'Stalled fermentation (6 days)',
  description:
    'Node A\'s ale stops fermenting about 40 h after pitching (yeast stress): gravity plateaus well above ' +
    'the expected FG and airlock activity dies away. Node B ferments normally for comparison.',
  asserts: 'over the last 48 h node A SG varies < 0.002 while staying > FG + 0.010, and airlock activity ends < 0.5/min.',
  durationMs: 6 * DAY,
  fleet: { profileA: 'ale', reportIntervalS: 900, pitchedHoursAgoA: 0, pitchedHoursAgoB: 0, curveA: { stallAtH: 40 } },
  build: () => undefined,
};

/* ------------------------------------- faults ------------------------------------- */

const sensorDisconnect: Scenario = {
  name: 'sensor-disconnect-reconnect',
  title: 'Temperature probe unplugged for 20 minutes',
  description:
    'Node A\'s temperature probe disconnects 30 min in and is plugged back in at 50 min. While it is out ' +
    'the channel reports status "fault" with value null, the node raises sensor_fault, and the band alert ' +
    'LED turns ON (fail-loud). Afterwards readings, flag and LED recover.',
  asserts: 'during the window ch0 is fault/null with sensor_fault and LED on; before and after it is ok with no sensor_fault.',
  durationMs: 2 * HOUR,
  fleet: { reportIntervalS: 30 },
  build: ({ fleet, t0 }) => {
    fleet.nodeA.sensorFaults.push({ ch: 0, from: t0 + 30 * MIN, to: t0 + 50 * MIN, mode: 'disconnected' });
  },
};

const sensorFaultValues: Scenario = {
  name: 'sensor-fault-values',
  title: 'Faulty sensor values (out of range, spike, stuck)',
  description:
    'Node A\'s temperature sensor returns an impossible 180 degC for 5 min (reported as fault + ' +
    'sensor_out_of_range, never as a value), then a single in-range 85 degC spike (reported as-is: the UI ' +
    'must not hide it), and its SG sensor gets stuck on one value for 15 min (a silent failure).',
  asserts: 'out-of-range samples are fault/null with sensor_out_of_range; the spike is ok at 85 and lights the LED and buzzer; stuck SG repeats one value.',
  durationMs: HOUR,
  fleet: { reportIntervalS: 30 },
  build: ({ fleet, t0 }) => {
    fleet.nodeA.sensorFaults.push(
      { ch: 0, from: t0 + 10 * MIN, to: t0 + 15 * MIN, mode: 'out_of_range', value: 180 },
      { ch: 0, from: t0 + 25 * MIN, to: t0 + 25 * MIN + 30 * S, mode: 'spike', value: 85 },
      { ch: 1, from: t0 + 35 * MIN, to: t0 + 50 * MIN, mode: 'stuck' },
    );
  },
};

const nodeOffline: Scenario = {
  name: 'node-offline-then-back',
  title: 'Node B loses its BLE link for 15 minutes',
  description:
    'The owner puts node B in manual mode and turns its LED on. Node B then drops off BLE at 10 min and ' +
    'returns at 25 min. The gateway stops relaying it (dashboard: stale, then offline); after 60 s alone ' +
    'the node reverts to auto (link_loss_fallback). On return the gateway publishes its State.',
  asserts: 'no node B telemetry during the gap; node A unaffected; after return node B reports mode auto with link_loss_fallback.',
  durationMs: HOUR,
  fleet: { reportIntervalS: 30 },
  build: ({ sim, fleet, at }) => {
    at(2 * MIN, () => sim.publishCommand(FLEET_IDS.nodeB, { type: 'setMode', mode: 'manual' }));
    at(3 * MIN, () => sim.publishCommand(FLEET_IDS.nodeB, { type: 'setOutput', output: 1, state: 'on', level: 60 }));
    at(10 * MIN, () => {
      fleet.gateway.setNodeLink(fleet.nodeB, false);
    });
    at(25 * MIN, () => {
      fleet.gateway.setNodeLink(fleet.nodeB, true);
    });
  },
};

const outage: Scenario = {
  name: 'gateway-outage-backfill',
  title: 'Gateway offline for 10 minutes, then backfill',
  description:
    'The gateway loses Wi-Fi/MQTT from 15 to 25 min (the 513 offline-recovery demo, >= 5 min). The broker ' +
    'publishes its Last Will; nodes keep sampling; the gateway buffers readings with their original ' +
    'timestamps in a small 30-reading ring buffer, dropping the oldest. On reconnect it publishes status, ' +
    'State, live telemetry, and backfill batches (oldest first) whose `dropped` counts the losses.',
  asserts: 'LWT then online status; no live telemetry during the outage; backfill timestamps are the originals, inside the outage, ascending, before the reconnect; dropped totals the overflow.',
  durationMs: HOUR,
  fleet: { reportIntervalS: 30, bufferCapacity: 30 },
  build: ({ fleet, at }) => {
    at(15 * MIN, () => {
      fleet.gateway.disconnect();
    });
    at(25 * MIN, () => {
      fleet.gateway.reconnect();
    });
  },
};

const outOfRange: Scenario = {
  name: 'out-of-range-alert',
  title: 'Fermentation fridge fails: temperature leaves the style band',
  description:
    'Node A\'s fridge fails 30 min in: the ale warms by up to 4 degC over an hour, holds, and is brought ' +
    'back by 2.5 h. The band LED turns on above 21 degC and only clears below 20.7 degC (hysteresis); the ' +
    'buzzer sounds above 23 degC.',
  asserts: 'the LED turns on only when the reading is > high and turns off only once <= high - hysteresis; the buzzer turns on at the peak.',
  durationMs: 3 * HOUR,
  fleet: {
    reportIntervalS: 60,
    curveA: {
      tempOffset: (h) => {
        const e = h - 24; // fleet pitched A 24 h before start
        if (e < 0.5) return 0;
        if (e < 1.5) return 4.2 * (e - 0.5);
        if (e < 1.85) return 4.2;
        if (e < 2.5) return 4.2 * (1 - (e - 1.85) / 0.65);
        return 0;
      },
    },
  },
  build: () => undefined,
};

/* ------------------------------- delivery anomalies ------------------------------- */

const duplicates: Scenario = {
  name: 'duplicate-and-out-of-order',
  title: 'QoS 1 duplicates, out-of-order delivery, repeated backfill',
  description:
    'Every 5th node A telemetry is delivered twice (QoS 1 redelivery), every 7th node B telemetry arrives ' +
    '45 s late (after the next one), and after a 6-minute outage each backfill batch is published twice ' +
    'with the same batchId. Storage must be idempotent and LATEST must never regress.',
  asserts: 'duplicates are byte-identical; some telemetry arrives with an older ts than one already delivered; ingesting via applyLatestPatch leaves LATEST at the max ts and history has one item per ts.',
  durationMs: 30 * MIN,
  fleet: { reportIntervalS: 30 },
  build: ({ fleet, at }) => {
    const counts = new Map<string, number>();
    fleet.gateway.publishFilter = (kind, _payload, nodeId) => {
      if (kind === 'backfill') return [0, 5 * S];
      if (kind !== 'telemetry') return [0];
      const n = (counts.get(nodeId) ?? 0) + 1;
      counts.set(nodeId, n);
      if (nodeId === FLEET_IDS.nodeA && n % 5 === 0) return [0, 900];
      if (nodeId === FLEET_IDS.nodeB && n % 7 === 0) return [45 * S];
      return [0];
    };
    at(10 * MIN, () => {
      fleet.gateway.disconnect();
    });
    at(16 * MIN, () => {
      fleet.gateway.reconnect();
    });
  },
};

/* ------------------------------------ security ------------------------------------ */

/** A valid-looking node A telemetry body published at `t`. */
function template(t: number, over: Partial<Telemetry> = {}): Telemetry {
  return {
    v: 1,
    gatewayId: FLEET_IDS.gateway,
    nodeId: FLEET_IDS.nodeA,
    seq: 4242,
    ts: t - 100,
    rxTs: t,
    mode: 'auto',
    channels: [{ ch: 0, kind: 'temperature', unit: 'degC', value: 19.5, status: 'ok' }],
    outputs: [],
    faults: [],
    ...over,
  };
}

/** Schedules one deliberately invalid uplink. */
function spoof(
  ctx: ScenarioContext,
  offsetMs: number,
  expect: RejectionReason,
  tag: string,
  note: string,
  build: (t: number) => { topic: string; payload?: unknown; raw?: string; publisherId?: string },
): void {
  const t = ctx.t0 + offsetMs;
  const m = build(t);
  ctx.sim.inject(t, {
    topic: m.topic,
    payload: m.payload ?? null,
    ...(m.raw === undefined ? {} : { raw: m.raw }),
    direction: 'uplink',
    publisherId: m.publisherId ?? FLEET_IDS.gateway,
    qos: 1,
    retain: false,
    valid: false,
    expect,
    tags: ['spoof', `spoof:${tag}`],
    note,
  });
}

const spoofed: Scenario = {
  name: 'spoofed-messages',
  title: 'Spoofed, malformed, stale and replayed messages',
  description:
    'Normal traffic interleaved with hostile messages: a gateway publishing on another gateway\'s topic, a ' +
    'provisioned gateway speaking for a node not bound to it, an unknown node, body/topic ID mismatch, ' +
    'schema violations (unknown field, out-of-range "ok" value, 5 decimals, wrong unit, wrong version, ' +
    'unsynced clock), an oversize payload, non-JSON, a non-contract topic, a stale (old but valid) reading, ' +
    'and downlink attacks: an expired command, a replayed seq, a retransmitted duplicate, and a command ' +
    'with an unknown field.',
  asserts: 'every invalid uplink fails checkIngest with exactly its `expect` reason; the stale reading is valid but older than LATEST; expired -> gateway ack expired, replay -> node ack replay, duplicate -> identical previous ack, unknown field -> gateway ack invalid.',
  durationMs: 20 * MIN,
  fleet: { reportIntervalS: 30 },
  build: (ctx) => {
    const { sim, t0 } = ctx;
    const A = FLEET_IDS.nodeA;
    const GW = FLEET_IDS.gateway;
    const ROGUE = FLEET_IDS.rogueGateway;
    const topicA = nodeTopic(GW, A, 'telemetry');
    spoof(ctx, 2 * MIN + 5 * S, 'acl_denied', 'cross-gateway', 'gateway publishes on another gateway\'s topic', (t) => ({ topic: topicA, payload: template(t), publisherId: ROGUE }));
    spoof(ctx, 2 * MIN + 10 * S, 'wrong_gateway', 'wrong-gateway', 'provisioned gateway speaks for a node bound elsewhere', (t) => ({ topic: nodeTopic(ROGUE, A, 'telemetry'), payload: template(t, { gatewayId: ROGUE }), publisherId: ROGUE }));
    spoof(ctx, 2 * MIN + 15 * S, 'unknown_node', 'unknown-node', 'node ID that was never provisioned', (t) => ({ topic: nodeTopic(GW, FLEET_IDS.unknownNode, 'telemetry'), payload: template(t, { nodeId: FLEET_IDS.unknownNode }) }));
    spoof(ctx, 2 * MIN + 20 * S, 'id_mismatch', 'id-mismatch', 'body nodeId differs from the topic', (t) => ({ topic: topicA, payload: template(t, { nodeId: FLEET_IDS.nodeB }) }));
    spoof(ctx, 3 * MIN + 5 * S, 'schema', 'unknown-field', 'unknown top-level field', (t) => ({ topic: topicA, payload: { ...template(t), debug: true } }));
    spoof(ctx, 3 * MIN + 10 * S, 'schema', 'ok-out-of-range', 'implausible value reported as ok', (t) => ({ topic: topicA, payload: template(t, { channels: [{ ch: 0, kind: 'temperature', unit: 'degC', value: 151, status: 'ok' }] }) }));
    spoof(ctx, 3 * MIN + 15 * S, 'schema', 'too-precise', 'value with 5 decimals (not representable on air)', (t) => ({ topic: topicA, payload: template(t, { channels: [{ ch: 0, kind: 'temperature', unit: 'degC', value: 19.12345, status: 'ok' }] }) }));
    spoof(ctx, 3 * MIN + 20 * S, 'schema', 'wrong-unit', 'unit does not match kind', (t) => ({ topic: topicA, payload: { ...template(t), channels: [{ ch: 0, kind: 'temperature', unit: 'hPa', value: 19.5, status: 'ok' }] } }));
    spoof(ctx, 3 * MIN + 25 * S, 'schema', 'wrong-version', 'wire version 2', (t) => ({ topic: topicA, payload: { ...template(t), v: 2 } }));
    spoof(ctx, 3 * MIN + 30 * S, 'schema', 'unsynced-clock', 'timestamp from an unsynced (1970) clock', () => ({ topic: topicA, payload: template(0, { ts: 1_000, rxTs: 1_100 }) }));
    spoof(ctx, 4 * MIN + 5 * S, 'oversize', 'oversize', 'payload above MAX_WIRE_PAYLOAD_BYTES', (t) => ({ topic: topicA, payload: { ...template(t), pad: 'x'.repeat(70_000) } }));
    spoof(ctx, 4 * MIN + 10 * S, 'not_json', 'not-json', 'truncated JSON', () => ({ topic: topicA, raw: '{"v":1,"gatewayId":' }));
    spoof(ctx, 4 * MIN + 15 * S, 'bad_topic', 'bad-topic', 'extra topic level', (t) => ({ topic: `${topicA}/extra`, payload: template(t) }));

    // Stale but valid: an hour-old reading (e.g. a confused gateway). Accepted into history,
    // must never replace the newer LATEST.
    sim.inject(t0 + 5 * MIN, {
      topic: topicA,
      payload: template(t0 + 5 * MIN - HOUR, { seq: 7 }),
      direction: 'uplink',
      publisherId: GW,
      qos: 1,
      retain: false,
      valid: true,
      tags: ['stale'],
      note: 'hour-old reading: stored as history, LATEST unchanged',
    });

    // Downlink attacks, answered by the gateway / node like real firmware would.
    sim.schedule(t0 + 6 * MIN, (t) => {
      sim.publishCommand(A, { type: 'requestState' }, { issuedAt: t - 2 * MIN, expiresAt: t - MIN, tags: ['cmd:expired'], note: 'expired command' });
    });
    let last: { cmdId: string; seq: number } | null = null;
    sim.schedule(t0 + 7 * MIN, () => {
      const c = sim.publishCommand(A, { type: 'setReportInterval', intervalS: 30 }, { tags: ['cmd:original'] });
      last = { cmdId: c.cmdId, seq: c.seq };
    });
    sim.schedule(t0 + 8 * MIN, () => {
      if (!last) return;
      sim.publishCommand(A, { type: 'setReportInterval', intervalS: 30 }, { cmdId: last.cmdId, seq: last.seq, tags: ['cmd:duplicate'], note: 'QoS 1 retransmission of the same command' });
    });
    sim.schedule(t0 + 9 * MIN, () => {
      if (!last) return;
      sim.publishCommand(A, { type: 'setReportInterval', intervalS: 30 }, { seq: last.seq, tags: ['cmd:replay'], note: 'different command reusing an accepted seq' });
    });
    sim.schedule(t0 + 10 * MIN, () => {
      sim.publishCommand(A, { type: 'requestState' }, { extra: { force: true }, tags: ['cmd:invalid'], note: 'unknown field in command' });
    });
  },
};

/* ------------------------------------ commands ------------------------------------ */

/** Issues `params` to `nodeId` at `offset`. */
function cmdAt(ctx: ScenarioContext, offset: number, nodeId: string, params: CommandParams, tags: string[] = []): void {
  ctx.at(offset, () => ctx.sim.publishCommand(nodeId, params, { tags }));
}

const commandAck: Scenario = {
  name: 'command-ack',
  title: 'Every command type acked with device-reported state',
  description:
    'The owner switches node A to manual, turns the LED on at 60 %, sounds and silences the buzzer, ' +
    'replaces the band rule, changes the report interval, identifies the node, requests state, and returns ' +
    'to auto. Each command gets a node ack carrying the resulting reported state, followed by a State.',
  asserts: 'every command gets exactly one node ack `applied` with matching cmdId/seq, after the command; reportedState reflects each change (LED on at 60 in manual, new rule, auto at the end).',
  durationMs: 10 * MIN,
  fleet: { reportIntervalS: 15 },
  build: (ctx) => {
    const A = FLEET_IDS.nodeA;
    cmdAt(ctx, 1 * MIN, A, { type: 'setMode', mode: 'manual' });
    cmdAt(ctx, 2 * MIN, A, { type: 'setOutput', output: 0, state: 'on', level: 60 });
    cmdAt(ctx, 3 * MIN, A, { type: 'setOutput', output: 1, state: 'on' });
    cmdAt(ctx, 4 * MIN, A, { type: 'setOutput', output: 1, state: 'off' });
    cmdAt(ctx, 5 * MIN, A, { type: 'setRule', rule: { output: 0, ch: 0, trigger: 'above', low: null, high: 22.5, hysteresis: 0.25, enabled: true } });
    cmdAt(ctx, 6 * MIN, A, { type: 'setReportInterval', intervalS: 60 });
    cmdAt(ctx, 7 * MIN, A, { type: 'identify', durationS: 5 });
    cmdAt(ctx, 8 * MIN, A, { type: 'requestState' });
    cmdAt(ctx, 9 * MIN, A, { type: 'setMode', mode: 'auto' });
  },
};

/** A passkey that is guaranteed to be wrong for `correct`. */
function wrongPasskey(correct: string): string {
  return String((Number(correct) + 1) % 1_000_000).padStart(6, '0');
}

const commandReject: Scenario = {
  name: 'command-reject',
  title: 'Commands rejected for every documented reason',
  description:
    'setOutput in auto mode (wrong_mode), a rule for a channel the node lacks (unsupported), a rule ' +
    'threshold outside the channel range (out_of_range), a command to a node that is off BLE ' +
    '(gateway: node_unreachable), a busy node (busy), a replayed seq (replay), and pairing node C with a ' +
    'wrong passkey (gateway: pairing_failed).',
  asserts: 'each command is rejected with its documented reason and origin; node rejections still carry reported state; gateway rejections carry none.',
  durationMs: 15 * MIN,
  fleet: { reportIntervalS: 30, withUnpairedNode: true },
  build: (ctx) => {
    const { sim, fleet, at } = ctx;
    const A = FLEET_IDS.nodeA;
    cmdAt(ctx, 1 * MIN, A, { type: 'setOutput', output: 0, state: 'on' }, ['expect:wrong_mode']);
    cmdAt(ctx, 2 * MIN, A, { type: 'setRule', rule: { output: 0, ch: 7, trigger: 'above', low: null, high: 20, hysteresis: 0.5, enabled: true } }, ['expect:unsupported']);
    cmdAt(ctx, 3 * MIN, A, { type: 'setRule', rule: { output: 0, ch: 0, trigger: 'above', low: null, high: 500, hysteresis: 0.5, enabled: true } }, ['expect:out_of_range']);
    at(4 * MIN, () => {
      fleet.gateway.setNodeLink(fleet.nodeB, false);
    });
    cmdAt(ctx, 5 * MIN, FLEET_IDS.nodeB, { type: 'requestState' }, ['expect:node_unreachable']);
    at(6 * MIN, () => {
      fleet.gateway.setNodeLink(fleet.nodeB, true);
    });
    at(7 * MIN, () => {
      fleet.nodeA.responder = { kind: 'reject', reason: 'busy' };
    });
    cmdAt(ctx, 7 * MIN + 1 * S, A, { type: 'requestState' }, ['expect:busy']);
    at(8 * MIN, () => {
      fleet.nodeA.responder = { kind: 'normal' };
    });
    let accepted = 0;
    at(9 * MIN, () => {
      accepted = sim.publishCommand(A, { type: 'identify', durationS: 3 }).seq;
    });
    at(9 * MIN + 30 * S, () => sim.publishCommand(A, { type: 'identify', durationS: 3 }, { seq: accepted, tags: ['expect:replay'] }));
    const C = fleet.nodeC;
    if (C) {
      at(10 * MIN, () => sim.publishCommand(C.nodeId, { type: 'startPairing', passkey: wrongPasskey(C.spec.passkey), windowS: 60 }, { tags: ['expect:pairing_failed'] }));
      at(10 * MIN + 20 * S, (t) => {
        C.powerCycle(t);
      });
    }
  },
};

const commandTimeout: Scenario = {
  name: 'command-timeout',
  title: 'Commands that never get an ack (timeout) and one that expires in transit',
  description:
    'Node A goes silent (radio drop / firmware hang) and a setMode command gets no ack: the API must ' +
    'report `timeout` after expiresAt + grace. The node then recovers and acks normally. Later the gateway ' +
    'is offline when a command is sent; it is delivered on reconnect after its TTL and the gateway acks expired.',
  asserts: 'the silent command has no ack at all; the recovery command is applied; the queued command gets a gateway ack `expired` only after the reconnect.',
  durationMs: 10 * MIN,
  fleet: { reportIntervalS: 30 },
  build: (ctx) => {
    const { fleet, at } = ctx;
    const A = FLEET_IDS.nodeA;
    at(1 * MIN, () => {
      fleet.nodeA.responder = { kind: 'silent' };
    });
    cmdAt(ctx, 1 * MIN + 30 * S, A, { type: 'setMode', mode: 'manual' }, ['expect:timeout']);
    at(3 * MIN, () => {
      fleet.nodeA.responder = { kind: 'normal' };
    });
    cmdAt(ctx, 4 * MIN, A, { type: 'requestState' }, ['expect:applied']);
    at(5 * MIN, () => {
      fleet.gateway.disconnect();
    });
    cmdAt(ctx, 5 * MIN + 30 * S, A, { type: 'requestState' }, ['expect:expired']);
    at(8 * MIN, () => {
      fleet.gateway.reconnect();
    });
  },
};

const pairing: Scenario = {
  name: 'pairing-from-web-app',
  title: 'Pair a button-less node from the web app',
  description:
    'Node C is new and unbonded. The owner sends startPairing with the passkey from the label (120 s ' +
    'window) and plugs the node in 40 s later, opening its boot pairing window. The gateway bonds, acks ' +
    'applied, publishes the node\'s State, and its telemetry starts flowing.',
  asserts: 'no node C uplink before pairing; a gateway ack `applied` for startPairing; then a State and telemetry for node C; the passkey never appears in any uplink.',
  durationMs: 15 * MIN,
  fleet: { reportIntervalS: 30, withUnpairedNode: true },
  build: ({ sim, fleet, at }) => {
    const C = fleet.nodeC;
    if (!C) return;
    at(1 * MIN, () => sim.publishCommand(C.nodeId, { type: 'startPairing', passkey: C.spec.passkey, windowS: 120 }));
    at(1 * MIN + 40 * S, (t) => {
      C.powerCycle(t);
    });
  },
};

/** All built-in scenarios, in documentation order. */
export const SCENARIO_LIST: readonly Scenario[] = [
  normalAle,
  lager,
  mead,
  sensorDisconnect,
  sensorFaultValues,
  nodeOffline,
  outage,
  outOfRange,
  stalled,
  duplicates,
  spoofed,
  commandAck,
  commandReject,
  commandTimeout,
  pairing,
];
