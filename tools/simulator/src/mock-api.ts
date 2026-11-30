/**
 * An in-memory, API-shaped mock backend driven by a simulator scenario. It ingests the
 * simulated MQTT stream exactly like the cloud does (checkIngest + the shared storage
 * mapping + applyLatestPatch) and answers REST requests with the shared DTOs rendered by
 * the shared views — so the web app (via MSW) sees the same shapes and semantics the real
 * API (phase 2D) will return, including 400/404/422 errors, `timeout` command status and
 * backfilled history.
 *
 * Transport-agnostic: `handle({method, path, query, body})` returns `{status, body}`; a
 * one-line MSW catch-all handler wraps it (see README). No auth here: the web app's mock
 * auth layer stands in for Cognito; the mock API assumes one signed-in owner.
 */
import {
  ApiError,
  ClaimNodeRequest,
  Command,
  CommandRequest,
  CommandStatus,
  HealthResponse,
  HistoryPage,
  HistoryQuery,
  NodeDetail,
  NodeList,
  NodeSettings,
  NodeSettingsPatch,
  AssistantRequest,
  AssistantResponse,
  CommandList,
  COMMAND_TTL_DAYS,
  HISTORY_LIMIT_DEFAULT,
  apiError,
  applyGatewayStatusPatch,
  applyLatestPatch,
  checkRuleAgainstCaps,
  commandStatusFromItem,
  epochMsToIso,
  historyItemFromReading,
  historyPointFromItem,
  isGatewayCommand,
  keys,
  latestPatchesFromState,
  latestPatchesFromTelemetry,
  gatewayPatchFromStatus,
  nodeDetailFromItems,
  nodeSummaryFromItems,
  normalizeClaimCode,
  patchesFromAck,
  redactCommandParams,
  ttlAfterDays,
  type ApiErrorCode,
  type Backfill,
  type CommandAck,
  type CommandItem,
  type GatewayStatus,
  type GatewayStatusItem,
  type HistoryItem,
  type LatestItem,
  type OwnershipItem,
  type State,
  type Telemetry,
} from '@autobrew/shared';
import type { SimEvent } from './events.js';
import { checkIngest, type IngestResult } from './ingest.js';
import { createScenario, type PreparedScenario, type Scenario } from './scenarios/index.js';

/** Fixed Cognito-style `sub` of the simulated owner (not a credential). */
export const MOCK_OWNER_SUB = '5e1a0000-0000-4000-8000-000000000001';

/** A REST request as seen by the mock (path may include the `/v1` prefix). */
export interface MockRequest {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

/** A REST response: HTTP status and JSON body (`null` for 204). */
export interface MockResponse {
  status: number;
  body: unknown;
}

/** Options for {@link createMockApi}. */
export interface MockApiOptions {
  /** Scenario to run (name or definition). Default `normal-ale-fermentation`. */
  scenario?: string | Scenario;
  seed?: number;
  /** Simulation start. Default: fixed date (manual clock) or "now" (wall clock). */
  startMs?: number;
  /**
   * `manual` (default): time only moves when you call `advanceTo` (tests).
   * `wall`: simulation time follows the wall clock times `speed` (dev server; e.g.
   * speed 60 = one simulated minute per second).
   */
  clock?: { kind: 'manual' } | { kind: 'wall'; speed?: number };
  /** Simulated time to fast-forward before serving (so history exists). Default 0. */
  prerollMs?: number;
  /** Which nodes the owner has already claimed: default every bonded node. */
  claimed?: 'all' | 'none' | readonly string[];
  /** Validate every response against the shared DTO schemas (throws on a bug). Default true. */
  validateResponses?: boolean;
}

/** Fake label values of a simulated node (for a dev-only "claim/pair" helper in the UI). */
export interface SimLabel {
  nodeId: string;
  displayName: string;
  claimCode: string;
  passkey: string;
}

/** The mock backend. */
export interface MockApi {
  readonly prepared: PreparedScenario;
  /** Current simulation time (epoch ms). */
  now(): number;
  /** Advances the simulation (and ingestion) to `ms`. */
  advanceTo(ms: number): void;
  /** Handles one REST request at the current simulation time. */
  handle(req: MockRequest): MockResponse;
  /** Uplinks the ingest path rejected (what the real DLQ would hold). */
  readonly dlq: { event: SimEvent; reason: string }[];
  /** Latest gateway presence by gateway ID. */
  readonly gatewayStatus: ReadonlyMap<string, GatewayStatus>;
  /** Fake label secrets of the fleet's nodes (dev helpers only; never real values). */
  readonly labels: readonly SimLabel[];
  /** Raw stored items, for assertions. */
  readonly store: {
    latest: ReadonlyMap<string, LatestItem>;
    history: ReadonlyMap<string, ReadonlyMap<string, HistoryItem>>;
    commands: ReadonlyMap<string, CommandItem>;
    owned: ReadonlyMap<string, OwnershipItem>;
  };
}

/** Response schema per operation, used when `validateResponses` is on. */
interface Schema {
  parse(data: unknown): unknown;
}

/** Minimal shape of a zod error (avoids a direct zod dependency). */
interface IssueList {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}

/** Opaque history cursor: hex of the last sort key (browser-safe, matches the cursor pattern). */
const toCursor = (sk: string): string => [...new TextEncoder().encode(sk)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromCursor = (c: string): string => new TextDecoder().decode(Uint8Array.from(c.match(/../g) ?? [], (h) => parseInt(h, 16)));

/** Creates a mock backend for a scenario. */
export function createMockApi(opts: MockApiOptions = {}): MockApi {
  const wall = opts.clock?.kind === 'wall';
  const speed = opts.clock?.kind === 'wall' ? (opts.clock.speed ?? 1) : 1;
  const startMs = opts.startMs ?? (wall ? Math.floor(Date.now() / 1000) * 1000 - (opts.prerollMs ?? 0) : undefined);
  const prepared = createScenario(opts.scenario ?? 'normal-ale-fermentation', {
    ...(opts.seed === undefined ? {} : { seed: opts.seed }),
    ...(startMs === undefined ? {} : { startMs }),
  });
  const { sim, fleet } = prepared;
  const validate = opts.validateResponses ?? true;
  const wallStart = Date.now();
  const simStartForWall = sim.startMs + (opts.prerollMs ?? 0);

  const latest = new Map<string, LatestItem>();
  const history = new Map<string, Map<string, HistoryItem>>();
  const commands = new Map<string, CommandItem>();
  const owned = new Map<string, OwnershipItem>();
  const gatewayStatus = new Map<string, GatewayStatus>();
  /** GW#id/STATUS items (ADR-0010), built with the same pure mapping as the real ingest (local mode: status + Last Will are authoritative). */
  const gatewayItems = new Map<string, GatewayStatusItem>();
  /** Bound gateway status for a node (META binding, never client input). */
  const gatewayOf = (nodeId: string): GatewayStatusItem | undefined => {
    const gw = sim.bindings.get(nodeId);
    return gw === undefined ? undefined : gatewayItems.get(gw);
  };
  const dlq: { event: SimEvent; reason: string }[] = [];
  let requestSeq = 0;

  const labels: SimLabel[] = fleet.nodes.map((n) => ({
    nodeId: n.nodeId,
    displayName: n.spec.displayName,
    claimCode: n.spec.claimCode,
    passkey: n.spec.passkey,
  }));

  /** Creates the ownership edge for a node. */
  const claim = (nodeId: string, at: number, displayName?: string): OwnershipItem => {
    const spec = fleet.nodes.find((n) => n.nodeId === nodeId)?.spec;
    const item: OwnershipItem = {
      ...keys.ownership(MOCK_OWNER_SUB, nodeId),
      nodeId,
      claimedAt: epochMsToIso(at),
      settings: { displayName: displayName ?? spec?.displayName ?? nodeId, channelLabels: [], outputLabels: [] },
    };
    owned.set(nodeId, item);
    return item;
  };
  const claimed = opts.claimed ?? 'all';
  for (const n of fleet.nodes) {
    const yes = claimed === 'all' ? n.bonded : claimed === 'none' ? false : claimed.includes(n.nodeId);
    if (yes) claim(n.nodeId, sim.startMs - 86_400_000);
  }

  /** Conditional LATEST update (same guard the DynamoDB adapter uses). */
  const patchLatest = (ids: { nodeId: string; gatewayId: string }, patches: ReturnType<typeof latestPatchesFromState>): void => {
    let item = latest.get(ids.nodeId);
    for (const p of patches) item = applyLatestPatch(item, ids, p).item;
    if (item) latest.set(ids.nodeId, item);
  };

  /** Idempotent history put (`attribute_not_exists(sk)`). */
  const putHistory = (h: HistoryItem): void => {
    const m = history.get(h.nodeId) ?? new Map<string, HistoryItem>();
    if (!m.has(h.sk)) m.set(h.sk, h);
    history.set(h.nodeId, m);
  };

  /** Records a command the cloud published (scenario-issued or via POST). Passkey redacted. */
  const recordCommand = (cmd: Command, at: number): CommandItem => {
    const { v: _v, cmdId, nodeId, seq, issuedAt: _i, expiresAt, ...params } = cmd;
    const item: CommandItem = {
      ...keys.nodeCommand(nodeId, cmdId),
      cmdId,
      nodeId,
      seq,
      type: cmd.type,
      params: redactCommandParams(params),
      status: 'pending',
      requestedBy: MOCK_OWNER_SUB,
      createdAt: epochMsToIso(at),
      expiresAt: epochMsToIso(expiresAt),
      ttl: ttlAfterDays(at, COMMAND_TTL_DAYS),
    };
    if (!commands.has(cmdId)) commands.set(cmdId, item);
    return commands.get(cmdId) ?? item;
  };

  /** Ingests one event like the IoT Rule -> ingest Lambda path. */
  const ingest = (e: SimEvent): void => {
    if (e.direction === 'downlink') {
      const c = Command.safeParse(e.payload);
      if (c.success) recordCommand(c.data, e.at);
      return;
    }
    const r: IngestResult = checkIngest(e, sim.bindings);
    if (!r.ok) {
      dlq.push({ event: e, reason: r.reason });
      return;
    }
    if (r.kind === 'status') {
      gatewayStatus.set(r.gatewayId, r.message as GatewayStatus);
      gatewayItems.set(r.gatewayId, applyGatewayStatusPatch(gatewayItems.get(r.gatewayId), gatewayPatchFromStatus(r.message as GatewayStatus, e.at, true)).item);
      return;
    }
    const ids = { nodeId: r.nodeId ?? '', gatewayId: r.gatewayId };
    switch (r.kind) {
      case 'telemetry': {
        const t = r.message as Telemetry;
        putHistory(historyItemFromReading(ids, t, 'live', e.at));
        patchLatest(ids, latestPatchesFromTelemetry(t, e.at));
        break;
      }
      case 'state': {
        const s = r.message as State;
        patchLatest(ids, latestPatchesFromState(s, e.at));
        sim.observeCommandSeq(s.nodeId, s.cmdSeq);
        break;
      }
      case 'backfill': {
        const b = r.message as Backfill;
        // Backfill NEVER writes LATEST: history only, original timestamps, src=backfill.
        for (const rd of b.readings) putHistory(historyItemFromReading(ids, rd, 'backfill', e.at, b.batchId));
        break;
      }
      case 'cmd/ack': {
        const a = r.message as CommandAck;
        const item = commands.get(a.cmdId);
        // Gateways may only claim `applied` for gateway-executed commands.
        if (a.origin === 'gateway' && a.result === 'applied' && item && !isGatewayCommand(item.type)) {
          dlq.push({ event: e, reason: 'gateway_applied_node_command' });
          return;
        }
        const { command, latest: lp } = patchesFromAck(a, e.at);
        // Condition `#status = pending AND seq = :seq` (late/duplicate acks are no-ops).
        if (item?.status === 'pending' && item.seq === a.seq && item.nodeId === a.nodeId) {
          commands.set(a.cmdId, { ...item, ...command });
        }
        if (lp) patchLatest(ids, [lp]);
        break;
      }
    }
  };
  sim.on(ingest);

  const now = (): number => (wall ? Math.floor(simStartForWall + (Date.now() - wallStart) * speed) : sim.now);
  const advanceTo = (ms: number): void => {
    if (ms > sim.now) sim.advanceTo(ms);
  };
  advanceTo(sim.startMs + (opts.prerollMs ?? 0));

  /* ------------------------------------ routing ------------------------------------ */

  const err = (code: ApiErrorCode, message: string, details?: { path: string; issue: string }[]): MockResponse => {
    const status = { validation_failed: 400, unauthorized: 401, forbidden: 403, not_found: 404, conflict: 409, payload_too_large: 413, unsupported_media_type: 415, unprocessable: 422, rate_limited: 429, internal: 500, service_unavailable: 503 }[code];
    return { status, body: apiError(code, message, `sim-${String(++requestSeq)}`, details) };
  };
  const zodErr = (e: IssueList): MockResponse =>
    err('validation_failed', 'Request failed validation.', e.issues.slice(0, 20).map((i) => ({ path: i.path.map(String).join('.').slice(0, 256) || '(root)', issue: i.message.slice(0, 256) })));
  const ok = (status: number, body: unknown, schema: Schema | null): MockResponse => {
    if (validate && schema) schema.parse(body); // a failure here is a simulator bug, not a client error
    return { status, body };
  };
  const notFound = (): MockResponse => err('not_found', 'Node not found.');

  /** Routes one request. */
  const route = (req: MockRequest, t: number): MockResponse => {
    const method = req.method.toUpperCase();
    const path = req.path.replace(/^.*?\/v1(?=\/)/, '').replace(/\/+$/, '');
    const seg = path.split('/').filter(Boolean);
    if (method === 'GET' && path === '/health') return ok(200, { status: 'ok', version: 'simulator' }, HealthResponse);
    if (seg[0] === 'assistant' && seg[1] === 'chat' && method === 'POST') {
      const p = AssistantRequest.safeParse(req.body);
      if (!p.success) return zodErr(p.error);
      const n = [...owned.values()][0];
      const l = n ? latest.get(n.nodeId) : undefined;
      const temp = l?.channels?.find((c) => c.kind === 'temperature');
      if (!n || !l?.ts || temp?.value == null) {
        return ok(200, { answer: 'The data does not support an answer yet: no readings have been received.', dataSufficient: false, citations: [], model: 'simulator' }, AssistantResponse);
      }
      return ok(200, {
        answer: `Simulated assistant: ${n.settings.displayName} last reported ${String(temp.value)} degC.`,
        dataSufficient: true,
        citations: [{ nodeId: n.nodeId, displayName: n.settings.displayName, ts: l.ts, fields: ['latest'], values: [{ name: 'temperature', value: `${String(temp.value)} degC` }] }],
        model: 'simulator',
      }, AssistantResponse);
    }
    if (seg[0] !== 'nodes') return err('not_found', 'Route not found.');
    if (seg.length === 1 && method === 'GET') {
      const items = [...owned.values()].map((o) => nodeSummaryFromItems(o, latest.get(o.nodeId), t));
      return ok(200, { items }, NodeList);
    }
    if (seg[1] === 'claim' && seg.length === 2 && method === 'POST') {
      const p = ClaimNodeRequest.safeParse(req.body);
      if (!p.success) return zodErr(p.error);
      const n = fleet.nodes.find((x) => x.nodeId === p.data.nodeId);
      // Unknown node and wrong code are indistinguishable (no enumeration).
      if (n?.spec.claimCode !== normalizeClaimCode(p.data.claimCode)) return notFound();
      const existing = owned.get(n.nodeId);
      const o = existing ?? claim(n.nodeId, t, p.data.displayName);
      return ok(existing ? 200 : 201, nodeDetailFromItems(o, latest.get(n.nodeId), t, gatewayOf(n.nodeId)), NodeDetail);
    }
    const nodeId = seg[1] ?? '';
    const own = owned.get(nodeId);
    if (!own) return notFound(); // BOLA: not owned == not found
    if (seg.length === 2) {
      if (method === 'GET') return ok(200, nodeDetailFromItems(own, latest.get(nodeId), t, gatewayOf(nodeId)), NodeDetail);
      if (method === 'DELETE') {
        owned.delete(nodeId);
        return { status: 204, body: null };
      }
    }
    if (seg[2] === 'history' && seg.length === 3 && method === 'GET') {
      const q = HistoryQuery.safeParse(req.query ?? {});
      if (!q.success) return zodErr(q.error);
      const from = q.data.cursor ? fromCursor(q.data.cursor) : `TS#${q.data.from}`;
      const to = `TS#${q.data.to}`;
      const limit = Number(q.data.limit ?? HISTORY_LIMIT_DEFAULT);
      const src = q.data.src ?? 'all';
      const all = [...(history.get(nodeId)?.values() ?? [])]
        .filter((h) => (q.data.cursor ? h.sk > from : h.sk >= from) && h.sk < to && (src === 'all' || h.src === src))
        .sort((a, b) => (a.sk < b.sk ? -1 : 1));
      const page = all.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = all.length > limit && last ? toCursor(last.sk) : null;
      return ok(200, { nodeId, items: page.map(historyPointFromItem), nextCursor }, HistoryPage);
    }
    if (seg[2] === 'settings' && seg.length === 3) {
      if (method === 'GET') return ok(200, own.settings, NodeSettings);
      if (method === 'PATCH') {
        const p = NodeSettingsPatch.safeParse(req.body);
        if (!p.success) return zodErr(p.error);
        const settings = { ...own.settings, ...p.data } as OwnershipItem['settings'];
        owned.set(nodeId, { ...own, settings });
        return ok(200, settings, NodeSettings);
      }
    }
    if (seg[2] === 'commands') {
      if (seg.length === 3 && method === 'GET') {
        const items = [...commands.values()]
          .filter((c) => c.nodeId === nodeId)
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.seq - a.seq))
          .slice(0, 50)
          .map((c) => commandStatusFromItem(c, t));
        return ok(200, { items }, CommandList);
      }
      if (seg.length === 3 && method === 'POST') {
        const p = CommandRequest.safeParse(req.body);
        if (!p.success) return zodErr(p.error);
        const c = p.data.command;
        if (c.type !== 'startPairing') {
          // Capability checks against the DEVICE-REPORTED caps (422 if none yet).
          const caps = latest.get(nodeId)?.caps;
          if (!caps) return err('unprocessable', 'The node has not reported its capabilities yet.');
          if (c.type === 'setOutput' && !caps.outputs.some((o) => o.id === c.output)) return err('unprocessable', 'The node has no such output.');
          if (c.type === 'setRule') {
            const issues = checkRuleAgainstCaps(c.rule, caps);
            if (issues.length > 0) return err('unprocessable', 'The rule does not fit this node.', issues.map((i) => ({ path: i.path.map(String).join('.'), issue: i.message })));
          }
        }
        const cmd = sim.publishCommand(nodeId, c, p.data.ttlS === undefined ? {} : { ttlS: p.data.ttlS });
        const item = commands.get(cmd.cmdId) ?? recordCommand(cmd, t);
        return ok(202, commandStatusFromItem(item, t), CommandStatus);
      }
      if (seg.length === 4 && method === 'GET') {
        const item = commands.get(seg[3] ?? '');
        if (item?.nodeId !== nodeId) return err('not_found', 'Command not found.');
        return ok(200, commandStatusFromItem(item, t), CommandStatus);
      }
    }
    return err('not_found', 'Route not found.');
  };

  return {
    prepared,
    now,
    advanceTo,
    handle: (req) => {
      advanceTo(now());
      const res = route(req, sim.now);
      if (validate && res.status >= 400) ApiError.parse(res.body);
      return res;
    },
    dlq,
    gatewayStatus,
    labels,
    store: { latest, history, commands, owned },
  };
}
