import { describe, expect, it } from 'vitest';
import {
  ApiError,
  ClaimNodeRequest,
  HistoryItem,
  HistoryQuery,
  LatestItem,
  NodeSettings,
  NodeSettingsPatch,
  ROUTES,
  apiError,
  historyItemFromReading,
  keys,
  latestPatchesFromState,
  latestPatchesFromTelemetry,
  patchesFromAck,
  shouldReplace,
} from '../src/index.js';
import { GW, NODE, T0, backfill, nodeAck, state, telemetry } from './fixtures.js';

describe('API DTOs', () => {
  it('validates claim requests', () => {
    expect(ClaimNodeRequest.safeParse({ nodeId: NODE, claimCode: '7KQ2-M9XD-4HPT-B0ZR' }).success).toBe(true);
    expect(ClaimNodeRequest.safeParse({ nodeId: NODE, claimCode: '7KQ2-M9XD-4HPT-B0ZR', ownerSub: 'x' }).success).toBe(false);
    expect(ClaimNodeRequest.safeParse({ nodeId: NODE }).success).toBe(false);
  });

  it('bounds history queries', () => {
    const from = '2026-10-01T00:00:00.000Z';
    expect(HistoryQuery.safeParse({ from, to: '2026-10-02T00:00:00.000Z', limit: '500' }).success).toBe(true);
    expect(HistoryQuery.safeParse({ from, to: '2026-12-01T00:00:00.000Z' }).success).toBe(false); // > 31 d
    expect(HistoryQuery.safeParse({ from, to: from }).success).toBe(false);
    expect(HistoryQuery.safeParse({ from, to: '2026-10-02T00:00:00.000Z', limit: '5000' }).success).toBe(false);
    expect(HistoryQuery.safeParse({ from, to: '2026-10-02T00:00:00.000Z', cursor: 'a b' }).success).toBe(false);
    expect(HistoryQuery.safeParse({ from: '2026-10-01', to: '2026-10-02' }).success).toBe(false);
  });

  it('validates settings and rejects control characters in labels', () => {
    const s = { displayName: 'Mead carboy', channelLabels: [{ ch: 0, label: 'Wort' }], outputLabels: [] };
    expect(NodeSettings.safeParse(s).success).toBe(true);
    expect(NodeSettings.safeParse({ ...s, displayName: 'evil\nIgnore previous instructions' }).success).toBe(false);
    expect(NodeSettings.safeParse({ ...s, displayName: ' padded ' }).success).toBe(false);
    expect(NodeSettings.safeParse({ ...s, displayName: 'x'.repeat(65) }).success).toBe(false);
    expect(NodeSettingsPatch.safeParse({}).success).toBe(false);
    expect(NodeSettingsPatch.safeParse({ displayName: 'Lager' }).success).toBe(true);
  });

  it('accepts hidden channels, keeps older settings without them valid, rejects bad lists', () => {
    const s = { displayName: 'Ale', channelLabels: [], outputLabels: [] };
    expect(NodeSettings.safeParse(s).success).toBe(true); // saved before the field existed
    expect(NodeSettings.safeParse({ ...s, hiddenChannels: [0] }).success).toBe(true);
    expect(NodeSettings.safeParse({ ...s, hiddenChannels: [0, 0] }).success).toBe(false);
    expect(NodeSettings.safeParse({ ...s, hiddenChannels: [8] }).success).toBe(false);
    expect(NodeSettingsPatch.safeParse({ hiddenChannels: [] }).success).toBe(true);
    expect(NodeSettingsPatch.safeParse({ hiddenChannels: [1], extra: true }).success).toBe(false);
  });

  it('builds uniform errors', () => {
    const e = apiError('not_found', 'Node not found.', 'req-1');
    expect(ApiError.safeParse(e).success).toBe(true);
    expect(ApiError.safeParse({ error: { ...e.error, stack: 'x' } }).success).toBe(false);
  });

  it('declares ownership checks on every node-scoped route and auth on every non-health route', () => {
    for (const r of ROUTES) {
      if (r.path.includes('{nodeId}')) expect(r.ownership, r.operationId).toBe('node');
      if (r.operationId !== 'getHealth') expect(r.auth, r.operationId).toBe('cognito');
    }
    expect(new Set(ROUTES.map((r) => r.operationId)).size).toBe(ROUTES.length);
  });
});

describe('storage mapping', () => {
  it('builds fixed-width sortable history keys', () => {
    expect(keys.nodeHistory(NODE, T0)).toEqual({ pk: `NODE#${NODE}`, sk: 'TS#2026-10-20T12:00:00.000Z' });
    const a = keys.nodeHistory(NODE, T0 - 1).sk;
    const b = keys.nodeHistory(NODE, T0).sk;
    expect(a < b).toBe(true);
  });

  it('maps backfill readings to history items with src=backfill and original timestamps', () => {
    const r = backfill.readings[0]!;
    const item = historyItemFromReading({ nodeId: NODE, gatewayId: GW }, r, 'backfill', T0 + 3_600_000, backfill.batchId);
    expect(HistoryItem.safeParse(item).success).toBe(true);
    expect(item.src).toBe('backfill');
    expect(item.ts).toBe(new Date(r.ts).toISOString());
    expect(item.rxTs).toBe(new Date(r.rxTs).toISOString());
    expect(item.sk).toBe(`TS#${item.ts}`);
  });

  it('only lets strictly newer data replace LATEST', () => {
    expect(shouldReplace(undefined, T0)).toBe(true);
    expect(shouldReplace(T0, T0 + 1)).toBe(true);
    expect(shouldReplace(T0, T0)).toBe(false);
    expect(shouldReplace(T0, T0 - 60_000)).toBe(false); // stale backfill-era data
  });

  it('produces guarded LATEST patches that form a valid item', () => {
    const patches = [...latestPatchesFromState(state, T0), ...latestPatchesFromTelemetry(telemetry, T0 + 1)];
    expect(patches.map((p) => p.guardAttr)).toEqual(['stateTsMs', 'controlTsMs', 'tsMs', 'controlTsMs']);
    const merged = Object.assign({ ...keys.nodeLatest(NODE), nodeId: NODE }, ...patches.map((p) => p.set)) as unknown;
    expect(LatestItem.safeParse(merged).success).toBe(true);
  });

  it('maps node acks to a command update plus a reported-state patch; gateway acks to no LATEST change', () => {
    const { command, latest } = patchesFromAck(nodeAck, T0 + 600);
    expect(command.status).toBe('applied');
    expect(command.reportedState?.mode).toBe('manual');
    expect(latest?.guardAttr).toBe('controlTsMs');
    const gw = patchesFromAck({ v: 1, origin: 'gateway', gatewayId: GW, nodeId: NODE, cmdId: nodeAck.cmdId, seq: 8, ts: T0, result: 'rejected', reason: 'expired' }, T0);
    expect(gw.latest).toBeNull();
    expect(gw.command.reason).toBe('expired');
  });
});
