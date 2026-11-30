/** Stream helpers for the simulator tests. */
import type { CommandAck, State, Telemetry } from '@autobrew/shared';
import type { SimEvent } from '../src/index.js';

/** Valid live/backfill uplinks of one kind for one node. */
export function uplinks(events: readonly SimEvent[], nodeId: string, kind: string): SimEvent[] {
  return events.filter((e) => e.direction === 'uplink' && e.valid && e.topic.endsWith(`/node/${nodeId}/${kind}`));
}

/** Telemetry payloads of a node (excluding injected stale/spoof messages). */
export function telemetry(events: readonly SimEvent[], nodeId: string): (Telemetry & { at: number })[] {
  return uplinks(events, nodeId, 'telemetry')
    .filter((e) => !e.tags.includes('stale'))
    .map((e) => ({ ...(e.payload as Telemetry), at: e.at }));
}

/** State payloads of a node. */
export function states(events: readonly SimEvent[], nodeId: string): (State & { at: number })[] {
  return uplinks(events, nodeId, 'state').map((e) => ({ ...(e.payload as State), at: e.at }));
}

/** Acks of a node. */
export function acks(events: readonly SimEvent[], nodeId: string): (CommandAck & { at: number })[] {
  return uplinks(events, nodeId, 'cmd/ack').map((e) => ({ ...(e.payload as CommandAck), at: e.at }));
}

/** Downlink commands carrying `tag`. */
export function commandsTagged(events: readonly SimEvent[], tag: string): SimEvent[] {
  return events.filter((e) => e.direction === 'downlink' && e.tags.includes(tag));
}

/** Value of channel `ch` in a telemetry message (null when faulted/missing). */
export function value(t: Telemetry, ch: number): number | null {
  return t.channels.find((c) => c.ch === ch)?.value ?? null;
}

/** State of output `id` in a telemetry message. */
export function out(t: Telemetry, id: number): 'on' | 'off' | undefined {
  return t.outputs.find((o) => o.id === id)?.state;
}

export const MIN = 60_000;
export const HOUR = 60 * MIN;
