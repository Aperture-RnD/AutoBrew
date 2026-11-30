/** Read-side mapping (api/views.ts) and the in-memory conditional LATEST update. */
import { describe, expect, it } from 'vitest';
import {
  COMMAND_ACK_GRACE_MS,
  CommandStatus,
  NodeDetail,
  NodeSummary,
  applyLatestPatch,
  commandStatusFromItem,
  deriveConnectivity,
  latestPatchesFromState,
  latestPatchesFromTelemetry,
  nodeDetailFromItems,
  nodeSummaryFromItems,
  type CommandItem,
  type LatestItem,
  type OwnershipItem,
} from '../src/index.js';
import { CMD_ID, GW, NODE, T0, state, telemetry } from './fixtures.js';

const SUB = '3f0b9c1e-2a4d-4b8e-9c71-5d2e8f6a1b30';
const owner: OwnershipItem = {
  pk: `USER#${SUB}`,
  sk: `NODE#${NODE}`,
  nodeId: NODE,
  claimedAt: new Date(T0 - 86_400_000).toISOString(),
  settings: { displayName: 'Ale carboy', channelLabels: [], outputLabels: [] },
};

/** Applies patches in order like the ingest adapter would. */
function apply(patches: ReturnType<typeof latestPatchesFromTelemetry>, start?: LatestItem): LatestItem | undefined {
  let item = start;
  for (const p of patches) item = applyLatestPatch(item, { nodeId: NODE, gatewayId: GW }, p).item;
  return item;
}

describe('applyLatestPatch', () => {
  it('applies newer data and refuses older or equal timestamps', () => {
    const first = apply(latestPatchesFromTelemetry(telemetry, T0 + 200));
    expect(first?.tsMs).toBe(T0);
    const older = { ...telemetry, ts: T0 - 60_000, rxTs: T0 - 59_900, seq: 1 };
    const r = applyLatestPatch(first, { nodeId: NODE, gatewayId: GW }, latestPatchesFromTelemetry(older, T0 + 300)[0]!);
    expect(r.applied).toBe(false);
    expect(r.item.tsMs).toBe(T0);
    const same = applyLatestPatch(first, { nodeId: NODE, gatewayId: GW }, latestPatchesFromTelemetry(telemetry, T0 + 400)[0]!);
    expect(same.applied).toBe(false);
  });
});

describe('views', () => {
  it('derives connectivity from lastSeenAt and the report interval', () => {
    expect(deriveConnectivity(null, 30, T0)).toBe('never');
    expect(deriveConnectivity(T0, 30, T0 + 90_000)).toBe('online');
    expect(deriveConnectivity(T0, 30, T0 + 90_001)).toBe('stale');
    expect(deriveConnectivity(T0, 30, T0 + 90_000 + 600_000)).toBe('stale');
    expect(deriveConnectivity(T0, 30, T0 + 90_000 + 600_001)).toBe('offline');
  });

  it('renders schema-valid summaries and details', () => {
    expect(NodeSummary.safeParse(nodeSummaryFromItems(owner, undefined, T0)).success).toBe(true);
    const latest = apply([...latestPatchesFromState(state, T0), ...latestPatchesFromTelemetry(telemetry, T0 + 1)]);
    const detail = nodeDetailFromItems(owner, latest, T0 + 1000);
    expect(NodeDetail.safeParse(detail).success).toBe(true);
    expect(detail.connectivity).toBe('online');
    expect(detail.latest?.channels).toEqual(telemetry.channels);
    expect(detail.device?.rules).toEqual(state.rules);
  });

  it('derives timeout for a pending command after expiry + grace', () => {
    const item: CommandItem = {
      pk: `NODE#${NODE}`,
      sk: `CMD#${CMD_ID}`,
      cmdId: CMD_ID,
      nodeId: NODE,
      seq: 9,
      type: 'requestState',
      params: { type: 'requestState' },
      status: 'pending',
      requestedBy: SUB,
      createdAt: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + 30_000).toISOString(),
      ttl: 1,
    };
    expect(commandStatusFromItem(item, T0 + 30_000 + COMMAND_ACK_GRACE_MS).status).toBe('pending');
    const timedOut = commandStatusFromItem(item, T0 + 30_001 + COMMAND_ACK_GRACE_MS);
    expect(timedOut.status).toBe('timeout');
    expect(CommandStatus.safeParse(timedOut).success).toBe(true);
  });
});
