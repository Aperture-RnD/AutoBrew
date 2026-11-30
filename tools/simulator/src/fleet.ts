/**
 * The standard simulated fleet: one gateway relaying two fermenter nodes (the course's
 * "two nodes" setup), plus an optional unpaired third node for the pairing flow. IDs are
 * FIXED (independent of the seed) so UIs, fixtures and the local stack can rely on them.
 */
import type { Rule } from '@autobrew/shared';
import type { VirtualGateway, VirtualNode } from './devices.js';
import { fakeClaimCode, fakePasskey } from './rng.js';
import { PROFILES, fermenterSignals, humiditySignal, type CurveOptions, type ProfileName } from './signals.js';
import type { Simulation } from './simulation.js';

/** Fixed IDs of the standard fleet. */
export const FLEET_IDS = {
  gateway: 'gw-51a000000001',
  /** A second, legitimately provisioned gateway with NO nodes bound to it (spoof tests). */
  rogueGateway: 'gw-51a0000000ff',
  nodeA: 'n-51a0000000000001',
  nodeB: 'n-51a0000000000002',
  /** Unpaired node used by the pairing flow. */
  nodeC: 'n-51a0000000000003',
  /** Well-formed ID that was never provisioned (spoof tests). */
  unknownNode: 'n-51a00000000000ee',
} as const;

/** Options for {@link createFleet}. */
export interface FleetOptions {
  profileA?: ProfileName;
  profileB?: ProfileName;
  reportIntervalS?: number;
  /** Hours before the simulation start at which each batch was pitched. */
  pitchedHoursAgoA?: number;
  pitchedHoursAgoB?: number;
  curveA?: CurveOptions;
  curveB?: CurveOptions;
  bufferCapacity?: number;
  /** Add the unpaired node C (needs `startPairing` + power cycle). */
  withUnpairedNode?: boolean;
}

/** Handles to the fleet's devices. */
export interface Fleet {
  gateway: VirtualGateway;
  nodeA: VirtualNode;
  nodeB: VirtualNode;
  nodeC: VirtualNode | null;
  nodes: VirtualNode[];
}

/** The alert rules a brewer would set for a profile: band alert LED + "too hot" buzzer. */
export function standardRules(profile: ProfileName, withBuzzer: boolean): Rule[] {
  const p = PROFILES[profile];
  const rules: Rule[] = [{ output: 0, ch: 0, trigger: 'outside', low: p.band.low, high: p.band.high, hysteresis: 0.3, enabled: true }];
  if (withBuzzer) rules.push({ output: 1, ch: 0, trigger: 'above', low: null, high: p.band.high + 2, hysteresis: 0.5, enabled: true });
  return rules;
}

/** Builds the standard fleet into `sim` and connects the gateway. */
export function createFleet(sim: Simulation, o: FleetOptions = {}): Fleet {
  const interval = o.reportIntervalS ?? 30;
  const profA = o.profileA ?? 'ale';
  const profB = o.profileB ?? profA;
  const HOUR = 3_600_000;
  const gateway = sim.addGateway({ gatewayId: FLEET_IDS.gateway, ...(o.bufferCapacity === undefined ? {} : { bufferCapacity: o.bufferCapacity }) });
  const secrets = (id: string) => {
    const r = sim.rng.fork(`label:${id}`);
    return { claimCode: fakeClaimCode(r), passkey: fakePasskey(r) };
  };

  const sigA = fermenterSignals(PROFILES[profA], sim.startMs - (o.pitchedHoursAgoA ?? 24) * HOUR, sim.rng.fork('nodeA'), o.curveA);
  const nodeA = sim.addNode(gateway, {
    nodeId: FLEET_IDS.nodeA,
    displayName: `Fermenter A (${PROFILES[profA].name})`,
    channels: [
      { ch: 0, kind: 'temperature', signal: sigA.temperature },
      { ch: 1, kind: 'specific_gravity', signal: sigA.specific_gravity },
      { ch: 2, kind: 'airlock_activity', signal: sigA.airlock_activity },
    ],
    outputs: [
      { id: 0, kind: 'led' },
      { id: 1, kind: 'buzzer' },
    ],
    rules: standardRules(profA, true),
    reportIntervalS: interval,
    ...secrets(FLEET_IDS.nodeA),
  }, sim.startMs + 1_000);

  const sigB = fermenterSignals(PROFILES[profB], sim.startMs - (o.pitchedHoursAgoB ?? 60) * HOUR, sim.rng.fork('nodeB'), o.curveB);
  const nodeB = sim.addNode(gateway, {
    nodeId: FLEET_IDS.nodeB,
    displayName: `Fermenter B (${PROFILES[profB].name})`,
    channels: [
      { ch: 0, kind: 'temperature', signal: sigB.temperature },
      { ch: 1, kind: 'airlock_activity', signal: sigB.airlock_activity },
      { ch: 2, kind: 'humidity', signal: humiditySignal(sim.rng.fork('nodeB')) },
    ],
    outputs: [
      { id: 0, kind: 'rgb_led' },
      { id: 1, kind: 'led' },
    ],
    rules: standardRules(profB, false),
    reportIntervalS: interval,
    ...secrets(FLEET_IDS.nodeB),
  }, sim.startMs + 7_000);

  let nodeC: VirtualNode | null = null;
  if (o.withUnpairedNode) {
    const sigC = fermenterSignals(PROFILES.mead, sim.startMs, sim.rng.fork('nodeC'));
    nodeC = sim.addNode(gateway, {
      nodeId: FLEET_IDS.nodeC,
      displayName: 'New mead fermenter',
      channels: [{ ch: 0, kind: 'temperature', signal: sigC.temperature }],
      outputs: [{ id: 0, kind: 'led' }],
      rules: standardRules('mead', false),
      reportIntervalS: interval,
      bonded: false,
      ...secrets(FLEET_IDS.nodeC),
    }, sim.startMs + 3_000);
  }

  sim.schedule(sim.startMs, () => {
    gateway.connect();
  });
  return { gateway, nodeA, nodeB, nodeC, nodes: [nodeA, nodeB, ...(nodeC ? [nodeC] : [])] };
}
