import { describe, expect, it } from 'vitest';
import {
  ClaimCode,
  CorrelationId,
  NodeId,
  gatewayStatusTopic,
  nodeIdFromUid,
  nodeTopic,
  normalizeClaimCode,
  parseTopic,
  uidFromNodeId,
} from '../src/index.js';
import { GW, NODE } from './fixtures.js';

describe('identifiers', () => {
  it('derives node IDs from the 64-bit hardware UID and back', () => {
    const id = nodeIdFromUid(0x1a2b3c4d5e6f7081n);
    expect(id).toBe(NODE);
    expect(NodeId.safeParse(id).success).toBe(true);
    expect(uidFromNodeId(id)).toBe(0x1a2b3c4d5e6f7081n);
    expect(nodeIdFromUid(1n)).toBe('n-0000000000000001');
    expect(uidFromNodeId('kitchen-node')).toBeNull();
    expect(() => nodeIdFromUid(-1n)).toThrow();
  });

  it('validates and normalizes claim codes', () => {
    expect(ClaimCode.safeParse('7KQ2-M9XD-4HPT-B0ZR').success).toBe(true);
    expect(ClaimCode.safeParse('7kq2-m9xd-4hpt-b0zr').success).toBe(false);
    expect(ClaimCode.safeParse('7KQ2-M9XD-4HPT-B0ZU').success).toBe(false); // U excluded
    expect(normalizeClaimCode(' 7kq2 m9xd 4hpt bozr ')).toBe('7KQ2-M9XD-4HPT-B0ZR');
    expect(normalizeClaimCode('7KQ2M9XD4HPTB0Z')).toBeNull();
    expect(normalizeClaimCode('x'.repeat(100))).toBeNull();
  });

  it('accepts only lower-case v4/v7 UUIDs as correlation IDs', () => {
    expect(CorrelationId.safeParse('0f8fad5b-d9cb-469f-a165-70867728950e').success).toBe(true);
    expect(CorrelationId.safeParse('0192b2a4-7c1e-7d2a-9f3b-1234567890ab').success).toBe(true);
    expect(CorrelationId.safeParse('0F8FAD5B-D9CB-469F-A165-70867728950E').success).toBe(false);
    expect(CorrelationId.safeParse('0f8fad5b-d9cb-169f-a165-70867728950e').success).toBe(false);
  });
});

describe('topics', () => {
  it('builds and parses every node topic kind', () => {
    for (const kind of ['telemetry', 'state', 'backfill', 'cmd', 'cmd/ack'] as const) {
      const t = nodeTopic(GW, NODE, kind);
      expect(t).toBe(`autobrew/v1/gw/${GW}/node/${NODE}/${kind}`);
      expect(parseTopic(t)).toEqual({ scope: 'node', gatewayId: GW, nodeId: NODE, kind });
    }
    expect(parseTopic(gatewayStatusTopic(GW))).toEqual({ scope: 'gateway', gatewayId: GW, kind: 'status' });
  });

  it('refuses to build topics from injected IDs', () => {
    expect(() => nodeTopic(GW, 'a/b', 'cmd')).toThrow();
    expect(() => nodeTopic('+', NODE, 'cmd')).toThrow();
    expect(() => nodeTopic(GW, '#', 'cmd')).toThrow();
  });

  it('rejects malformed, wildcard, wrong-version and extra-level topics', () => {
    for (const t of [
      `autobrew/v1/gw/${GW}/node/+/telemetry`,
      `autobrew/v1/gw/${GW}/node/#`,
      `autobrew/v2/gw/${GW}/node/${NODE}/telemetry`,
      `autobrew/v1/gw/${GW}/node/${NODE}/telemetry/x`,
      `autobrew/v1/gw/${GW}/node/${NODE}/reboot`,
      `autobrew/v1/gw/GW-UPPER/node/${NODE}/state`,
      `/autobrew/v1/gw/${GW}/status`,
    ]) {
      expect(parseTopic(t), t).toBeNull();
    }
  });
});
