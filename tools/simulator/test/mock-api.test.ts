/** The API-shaped mock backend (what web/ wraps in MSW handlers). Responses are schema-validated. */
import { describe, expect, it } from 'vitest';
import { COMMAND_ACK_GRACE_MS } from '@autobrew/shared';
import { FLEET_IDS, createMockApi } from '../src/index.js';

const A = FLEET_IDS.nodeA;
const MIN = 60_000;

describe('mock API', () => {
  it('lists claimed nodes with device-reported data and hides unclaimed ones (404)', () => {
    const api = createMockApi({ scenario: 'pairing-from-web-app', prerollMs: 30_000 });
    const list = api.handle({ method: 'GET', path: '/v1/nodes' });
    expect(list.status).toBe(200);
    const items = (list.body as { items: { nodeId: string; connectivity: string; latest: unknown }[] }).items;
    expect(items.map((i) => i.nodeId)).toEqual([A, FLEET_IDS.nodeB]);
    expect(items[0]!.connectivity).toBe('online');
    expect(items[0]!.latest).not.toBeNull();
    expect(api.handle({ method: 'GET', path: `/v1/nodes/${FLEET_IDS.nodeC}` }).status).toBe(404);
  });

  it('claims with the label code (and rejects a wrong one with the same 404), then pairs', () => {
    const api = createMockApi({ scenario: 'pairing-from-web-app', prerollMs: 10_000 });
    const label = api.labels.find((l) => l.nodeId === FLEET_IDS.nodeC)!;
    const wrong = label.claimCode.replace(/^./, (c) => (c === '0' ? '1' : '0'));
    expect(api.handle({ method: 'POST', path: '/v1/nodes/claim', body: { nodeId: label.nodeId, claimCode: wrong } }).status).toBe(404);
    expect(api.handle({ method: 'POST', path: '/v1/nodes/claim', body: { nodeId: label.nodeId, claimCode: label.claimCode } }).status).toBe(201);
    // The scenario itself pairs node C at +1 min; check the device data then flows.
    api.advanceTo(api.prepared.sim.startMs + 5 * MIN);
    const detail = api.handle({ method: 'GET', path: `/v1/nodes/${label.nodeId}` }).body as { device: unknown; connectivity: string };
    expect(detail.device).not.toBeNull();
    expect(detail.connectivity).toBe('online');
  });

  it('startPairing via POST never echoes or stores the passkey', () => {
    const api = createMockApi({ scenario: 'command-reject', claimed: 'all' });
    const label = api.labels.find((l) => l.nodeId === FLEET_IDS.nodeC)!;
    api.handle({ method: 'POST', path: '/v1/nodes/claim', body: { nodeId: label.nodeId, claimCode: label.claimCode } });
    const r = api.handle({ method: 'POST', path: `/v1/nodes/${label.nodeId}/commands`, body: { command: { type: 'startPairing', passkey: label.passkey, windowS: 60 } } });
    expect(r.status).toBe(202);
    expect(JSON.stringify(r.body)).not.toContain(label.passkey);
    expect(JSON.stringify([...api.store.commands.values()])).not.toContain(label.passkey);
  });

  it('sends a command and reports the device-reported result; validation and 422 errors', () => {
    const api = createMockApi({ scenario: 'normal-ale-fermentation', prerollMs: MIN });
    const bad = api.handle({ method: 'POST', path: `/v1/nodes/${A}/commands`, body: { command: { type: 'setMode', mode: 'auto', seq: 1 } } });
    expect(bad.status).toBe(400);
    const noOutput = api.handle({ method: 'POST', path: `/v1/nodes/${A}/commands`, body: { command: { type: 'setOutput', output: 3, state: 'on' } } });
    expect(noOutput.status).toBe(422);
    const r = api.handle({ method: 'POST', path: `/v1/nodes/${A}/commands`, body: { command: { type: 'setMode', mode: 'manual' } } });
    expect(r).toMatchObject({ status: 202, body: { status: 'pending' } });
    const id = (r.body as { cmdId: string }).cmdId;
    api.advanceTo(api.now() + 1_000);
    const s = api.handle({ method: 'GET', path: `/v1/nodes/${A}/commands/${id}` });
    expect(s.body).toMatchObject({ status: 'applied', origin: 'node', reportedState: { mode: 'manual' } });
    expect((api.handle({ method: 'GET', path: `/v1/nodes/${A}/commands` }).body as { items: unknown[] }).items[0]).toMatchObject({ cmdId: id });
  });

  it('derives timeout when the node stays silent', () => {
    const api = createMockApi({ scenario: 'command-timeout' });
    api.advanceTo(api.prepared.sim.startMs + 2 * MIN); // node is silent from 1 min
    const r = api.handle({ method: 'POST', path: `/v1/nodes/${A}/commands`, body: { command: { type: 'requestState' }, ttlS: 10 } });
    const id = (r.body as { cmdId: string }).cmdId;
    api.advanceTo(api.now() + 10_000 + COMMAND_ACK_GRACE_MS + 1);
    expect(api.handle({ method: 'GET', path: `/v1/nodes/${A}/commands/${id}` }).body).toMatchObject({ status: 'timeout', reportedState: null });
  });

  it('serves paginated history with backfilled points marked', () => {
    const api = createMockApi({ scenario: 'gateway-outage-backfill' });
    api.advanceTo(api.prepared.endMs);
    const from = new Date(api.prepared.sim.startMs).toISOString();
    const to = new Date(api.prepared.endMs).toISOString();
    const p1 = api.handle({ method: 'GET', path: `/v1/nodes/${A}/history`, query: { from, to, limit: '50' } }).body as { items: { src: string; ts: string }[]; nextCursor: string | null };
    expect(p1.items).toHaveLength(50);
    expect(p1.nextCursor).not.toBeNull();
    const backfill = api.handle({ method: 'GET', path: `/v1/nodes/${A}/history`, query: { from, to, src: 'backfill' } }).body as { items: { src: string }[] };
    expect(backfill.items.length).toBeGreaterThan(5);
    expect(backfill.items.every((i) => i.src === 'backfill')).toBe(true);
    const p2 = api.handle({ method: 'GET', path: `/v1/nodes/${A}/history`, query: { from, to, limit: '50', cursor: p1.nextCursor! } }).body as { items: { ts: string }[] };
    expect(p2.items[0]!.ts > p1.items.at(-1)!.ts).toBe(true);
    expect(api.handle({ method: 'GET', path: `/v1/nodes/${A}/history`, query: { from: to, to: from } }).status).toBe(400);
  });

  it('updates settings and releases nodes', () => {
    const api = createMockApi();
    expect(api.handle({ method: 'PATCH', path: `/v1/nodes/${A}/settings`, body: { displayName: 'Porter' } }).body).toMatchObject({ displayName: 'Porter' });
    expect(api.handle({ method: 'PATCH', path: `/v1/nodes/${A}/settings`, body: { displayName: 'bad\nname' } }).status).toBe(400);
    expect(api.handle({ method: 'DELETE', path: `/v1/nodes/${A}` }).status).toBe(204);
    expect(api.handle({ method: 'GET', path: `/v1/nodes/${A}` }).status).toBe(404);
    expect(api.handle({ method: 'GET', path: '/v1/health' }).status).toBe(200);
  });

  it('node detail shows the bound gateway going offline and coming back (ADR-0010)', () => {
    const api = createMockApi({ scenario: 'gateway-outage-backfill' });
    const t0 = api.now();
    const gw = () => (api.handle({ method: 'GET', path: `/v1/nodes/${A}` }).body as { gateway: { online: boolean; since: string } | null }).gateway;
    api.advanceTo(t0 + 10 * MIN);
    expect(gw()?.online).toBe(true);
    api.advanceTo(t0 + 20 * MIN);
    expect(gw()?.online).toBe(false);
    api.advanceTo(t0 + 30 * MIN);
    const back = gw();
    expect(back?.online).toBe(true);
    expect(Date.parse(back?.since ?? '')).toBeGreaterThanOrEqual(t0 + 25 * MIN);
  });
});
