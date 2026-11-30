/** Gateway connectivity storage (ADR-0010): pure mapping, in-memory guards, exposure. */
import { describe, expect, it } from 'vitest';
import {
  GATEWAY_EVENT_TTL_DAYS,
  GatewayEventItem,
  GatewayStatusItem,
  NodeDetail,
  PresenceEvent,
  applyGatewayStatusPatch,
  gatewayEventItem,
  gatewayPatchFromPresence,
  gatewayPatchFromStatus,
  gatewaySummaryFromItem,
  keys,
  nodeDetailFromItems,
  type GatewayStatus,
  type GatewayStatusItem as GatewayStatusItemT,
  type GatewayStatusPatch,
  type OwnershipItem,
} from '../src/index.js';
import { GW, NODE, T0 } from './fixtures.js';

const status = (online: boolean, ts?: number, extra: Partial<GatewayStatus> = {}): GatewayStatus => ({
  v: 1,
  gatewayId: GW,
  online,
  ...(ts === undefined ? {} : { ts }),
  ...extra,
});

/** Applies patches in order like the ingest adapter would; returns the item and transitions. */
function run(patches: (GatewayStatusPatch | null)[]): { item: GatewayStatusItemT | undefined; transitions: boolean[] } {
  let item: GatewayStatusItemT | undefined;
  const transitions: boolean[] = [];
  for (const p of patches) {
    if (p === null) continue;
    const r = applyGatewayStatusPatch(item, p);
    item = r.item;
    transitions.push(r.transition);
  }
  return { item, transitions };
}

describe('gateway status mapping', () => {
  it('keys live in the GW# partition', () => {
    expect(keys.gatewayStatus(GW)).toEqual({ pk: `GW#${GW}`, sk: 'STATUS' });
    expect(keys.gatewayEvent(GW, T0).sk).toBe(`EV#${new Date(T0).toISOString()}`);
  });

  it('locally, status + Last Will drive online/offline and since changes only on transitions', () => {
    const { item, transitions } = run([
      gatewayPatchFromStatus(status(true, T0, { buffered: 0, fw: '1.0.0', nodes: [NODE] }), T0 + 5, true),
      gatewayPatchFromStatus(status(true, T0 + 60_000, { buffered: 0 }), T0 + 60_005, true),
      // Last Will: no ts, broker publishes at disconnect -> ingest time is used
      gatewayPatchFromStatus(status(false), T0 + 120_000, true),
    ]);
    expect(transitions).toEqual([true, false, true]);
    expect(item?.online).toBe(false);
    expect(item?.since).toBe(new Date(T0 + 120_000).toISOString());
    expect(item?.fw).toBe('1.0.0');
    expect(GatewayStatusItem.parse(item)).toEqual(item);
  });

  it('an older event delivered late never flips the state back', () => {
    const { item, transitions } = run([
      gatewayPatchFromStatus(status(true, T0), T0, true),
      gatewayPatchFromStatus(status(true, T0 + 3000), T0 + 3000, true),
      gatewayPatchFromStatus(status(false, T0 + 2000), T0 + 4000, true),
    ]);
    expect(item?.online).toBe(true);
    expect(transitions).toEqual([true, false, false]);
  });

  it('in AWS mode status messages only add detail; presence events are the source of truth', () => {
    const detailOnly = gatewayPatchFromStatus(status(false, T0, { buffered: 12 }), T0, false);
    expect(detailOnly.online).toBeNull();
    const connected = PresenceEvent.parse({ clientId: GW, timestamp: T0 + 10, eventType: 'connected', versionNumber: 3 });
    const { item } = run([detailOnly, gatewayPatchFromPresence(connected, T0 + 20)]);
    expect(item?.online).toBe(true);
    expect(item?.onlineSource).toBe('presence');
    expect(item?.buffered).toBe(12);
  });

  it('ignores the DUPLICATE_CLIENTID disconnect of a replaced session', () => {
    const kicked = PresenceEvent.parse({
      clientId: GW,
      timestamp: T0,
      eventType: 'disconnected',
      disconnectReason: 'DUPLICATE_CLIENTID',
    });
    expect(gatewayPatchFromPresence(kicked, T0)).toBeNull();
  });

  it('rejects presence events for non-gateway client IDs and unknown fields', () => {
    expect(PresenceEvent.safeParse({ clientId: 'svc.api', timestamp: T0, eventType: 'connected' }).success).toBe(false);
    expect(
      PresenceEvent.safeParse({ clientId: GW, timestamp: T0, eventType: 'connected', ipAddress: '192.0.2.1' }).success,
    ).toBe(false);
  });

  it('builds EV# items with the buffered count at reconnect and a 90-day TTL', () => {
    const p = gatewayPatchFromStatus(status(true, T0, { buffered: 42 }), T0 + 1, true);
    const ev = gatewayEventItem(p);
    expect(GatewayEventItem.parse(ev)).toEqual(ev);
    expect(ev?.buffered).toBe(42);
    expect(ev?.ttl).toBe(Math.floor(T0 / 1000) + GATEWAY_EVENT_TTL_DAYS * 86_400);
    expect(gatewayEventItem(gatewayPatchFromStatus(status(true, T0), T0, false))).toBeNull();
  });
});

describe('gateway summary exposure', () => {
  const owner: OwnershipItem = {
    pk: 'USER#3f0b9c1e-2a4d-4b8e-9c71-5d2e8f6a1b30',
    sk: `NODE#${NODE}`,
    nodeId: NODE,
    claimedAt: new Date(T0 - 86_400_000).toISOString(),
    settings: { displayName: 'Ale carboy', channelLabels: [], outputLabels: [] },
  };

  it('exposes only online, since and buffered (never fw or other node IDs)', () => {
    const { item } = run([
      gatewayPatchFromStatus(status(true, T0, { fw: '1.2.3', nodes: [NODE, 'n-ffffffffffffffff'], buffered: 3 }), T0, true),
    ]);
    const detail = nodeDetailFromItems(owner, undefined, T0, item);
    expect(NodeDetail.parse(detail)).toEqual(detail);
    expect(detail.gateway).toEqual({ online: true, since: new Date(T0).toISOString(), buffered: 3 });
    expect(JSON.stringify(detail)).not.toContain('n-ffffffffffffffff');
    expect(JSON.stringify(detail)).not.toContain('1.2.3');
  });

  it('is null until an online state is known', () => {
    expect(gatewaySummaryFromItem(undefined)).toBeNull();
    const detailOnly = run([gatewayPatchFromStatus(status(true, T0, { buffered: 1 }), T0, false)]).item;
    expect(gatewaySummaryFromItem(detailOnly)).toBeNull();
    expect(nodeDetailFromItems(owner, undefined, T0).gateway).toBeNull();
  });
});
