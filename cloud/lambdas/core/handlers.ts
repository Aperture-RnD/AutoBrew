// SPDX-License-Identifier: UNLICENSED
/**
 * One handler per OpenAPI operation (shared ROUTES). Handlers run AFTER the router has
 * authenticated the caller, validated path/query/body shapes and — for every route with a
 * `{nodeId}` path parameter — performed the ownership check, so `ctx.owner` is the
 * caller's own USER#sub/NODE#id edge. Handlers only ever use `ctx.caller.sub`.
 */
import {
  ClaimNodeRequest,
  CommandRequest,
  CorrelationId,
  HISTORY_LIMIT_DEFAULT,
  HistoryQuery,
  MAX_NODES_PER_USER,
  NodeSettings,
  NodeSettingsPatch,
  commandStatusFromItem,
  historyPointFromItem,
  keys,
  nodeDetailFromItems,
  nodeSummaryFromItems,
  type NodeDetail,
  type OwnershipItem,
} from "@autobrew/shared";
import { answerQuestion } from "./assistant.ts";
import { hashClaimCode, verifyClaimCode, generateClaimCode } from "./claim-code.ts";
import { sendCommand } from "./commands.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import {
  HttpError,
  nodeNotFound,
  ok,
  validationError,
  type ApiRequest,
  type ApiResponse,
} from "./http.ts";
import type { ApiDeps, Caller } from "./ports.ts";
import { CLAIM_LIMIT, enforceRateLimit } from "./rate-limits.ts";

/** What the router hands a handler. */
export interface HandlerCtx {
  deps: ApiDeps;
  req: ApiRequest;
  /** null only for unauthenticated routes (`/health`). */
  caller: Caller | null;
  params: { nodeId?: string; cmdId?: string };
  /** Parsed JSON body (shape not yet validated) or undefined. */
  body: unknown;
  /** The caller's ownership edge for `params.nodeId` (ownership routes only). */
  owner: OwnershipItem | null;
}

export type Handler = (ctx: HandlerCtx) => Promise<ApiResponse>;

/** Narrowing helpers: the router guarantees these for the routes that use them. */
const callerOf = (c: HandlerCtx): Caller => {
  if (c.caller === null) throw new Error("route requires a caller");
  return c.caller;
};
const ownerOf = (c: HandlerCtx): OwnershipItem => {
  if (c.owner === null) throw nodeNotFound();
  return c.owner;
};

/** Builds the node detail, including the BOUND gateway's summary (ADR-0010 §4). */
async function nodeDetail(deps: ApiDeps, owner: OwnershipItem): Promise<NodeDetail> {
  const [latest, meta] = await Promise.all([
    deps.store.getLatest(owner.nodeId),
    deps.store.getMeta(owner.nodeId),
  ]);
  // Gateway from META (provisioning binding), never from LATEST or any client input, so
  // an owner only ever sees the gateway their own node is bound to.
  const gw = meta === null ? null : await deps.store.getGatewayStatus(meta.gatewayId);
  return nodeDetailFromItems(owner, latest ?? undefined, deps.now(), gw);
}

/** Lazily created verifier for unknown nodes, so "no such node" costs the same scrypt. */
let dummyVerifier: Promise<string> | undefined;

/** POST /nodes/claim. */
const claimNode: Handler = async (c) => {
  const { deps } = c;
  const sub = callerOf(c).sub;
  const p = ClaimNodeRequest.safeParse(c.body);
  if (!p.success) throw validationError(p.error);
  // Count the attempt BEFORE checking the code, so failed guesses are limited too.
  await enforceRateLimit(deps, CLAIM_LIMIT, sub);

  const meta = await deps.store.getMeta(p.data.nodeId);
  dummyVerifier ??= hashClaimCode(generateClaimCode());
  // Constant-time scrypt compare; an unknown node runs the same work against a dummy, and
  // both failures return the identical 404 (no node-ID enumeration).
  const valid = await verifyClaimCode(
    p.data.claimCode,
    meta?.claimCodeHash ?? (await dummyVerifier),
  );
  if (meta === null || !valid)
    throw new HttpError("not_found", "Node not found or wrong claim code.");
  if (meta.ownerSub !== undefined && meta.ownerSub !== sub) {
    // Only reachable with the correct label code: the node was sold/given away without
    // being released. Telling the holder of the code is not an enumeration risk.
    throw new HttpError("conflict", "This node is registered to another account.");
  }

  const existing = await deps.store.getOwnership(sub, meta.nodeId);
  if (existing !== null) return ok(200, await nodeDetail(deps, existing), c.req.requestId);
  const mine = await deps.store.listOwnerships(sub, MAX_NODES_PER_USER);
  if (mine.length >= MAX_NODES_PER_USER) {
    throw new HttpError(
      "unprocessable",
      `An account can register at most ${MAX_NODES_PER_USER} nodes.`,
    );
  }

  const edge: OwnershipItem = {
    ...keys.ownership(sub, meta.nodeId),
    nodeId: meta.nodeId,
    claimedAt: new Date(deps.now()).toISOString(),
    settings: NodeSettings.parse({
      displayName: p.data.displayName ?? meta.nodeId,
      channelLabels: [],
      outputLabels: [],
    }),
  };
  const r = await deps.store.claimNode(sub, meta.nodeId, edge);
  if (r === "owned_by_other")
    throw new HttpError("conflict", "This node is registered to another account.");
  if (r === "unknown_node") throw new HttpError("not_found", "Node not found or wrong claim code.");
  const owner = r === "already_owned" ? await deps.store.getOwnership(sub, meta.nodeId) : edge;
  if (owner === null) throw nodeNotFound();
  deps.log.info("node claimed", { nodeId: meta.nodeId, result: r });
  return ok(r === "claimed" ? 201 : 200, await nodeDetail(deps, owner), c.req.requestId);
};

/** GET /nodes. */
const listNodes: Handler = async (c) => {
  const { deps } = c;
  const owned = await deps.store.listOwnerships(callerOf(c).sub, MAX_NODES_PER_USER);
  const latest = await deps.store.batchGetLatest(owned.map((o) => o.nodeId));
  const now = deps.now();
  const items = owned.map((o) => nodeSummaryFromItems(o, latest.get(o.nodeId), now));
  return ok(200, { items }, c.req.requestId);
};

/** GET /nodes/{nodeId}. */
const getNode: Handler = async (c) =>
  ok(200, await nodeDetail(c.deps, ownerOf(c)), c.req.requestId);

/** DELETE /nodes/{nodeId}. */
const releaseNode: Handler = async (c) => {
  const owner = ownerOf(c);
  if (!(await c.deps.store.releaseNode(callerOf(c).sub, owner.nodeId))) throw nodeNotFound();
  c.deps.log.info("node released", { nodeId: owner.nodeId });
  return ok(204, null, c.req.requestId);
};

/** GET /nodes/{nodeId}/history. */
const getNodeHistory: Handler = async (c) => {
  const owner = ownerOf(c);
  const q = HistoryQuery.safeParse(c.req.query);
  if (!q.success) throw validationError(q.error);
  const src = q.data.src ?? "all";
  const binding = { nodeId: owner.nodeId, from: q.data.from, to: q.data.to, src };
  const signer = await c.deps.cursorSigner();
  let afterSk: string | undefined;
  if (q.data.cursor !== undefined) {
    const s = await decodeCursor(signer, binding, q.data.cursor);
    if (s === null) {
      throw new HttpError("validation_failed", "Request failed validation.", {
        details: [{ path: "cursor", issue: "invalid or not issued for this query" }],
      });
    }
    afterSk = s;
  }
  // [from, to): DynamoDB BETWEEN is inclusive, so the upper bound is to − 1 ms.
  const fromSk = keys.nodeHistory(owner.nodeId, Date.parse(q.data.from)).sk;
  const toSk = keys.nodeHistory(owner.nodeId, Date.parse(q.data.to) - 1).sk;
  const page = await c.deps.store.queryHistory(owner.nodeId, {
    fromSk,
    toSk,
    ...(afterSk === undefined ? {} : { afterSk }),
    limit: Number(q.data.limit ?? HISTORY_LIMIT_DEFAULT),
    ...(src === "all" ? {} : { src }),
  });
  const nextCursor = page.lastSk === null ? null : await encodeCursor(signer, binding, page.lastSk);
  return ok(
    200,
    { nodeId: owner.nodeId, items: page.items.map(historyPointFromItem), nextCursor },
    c.req.requestId,
  );
};

/** GET /nodes/{nodeId}/settings. */
const getNodeSettings: Handler = (c) =>
  Promise.resolve(ok(200, ownerOf(c).settings, c.req.requestId));

/** PATCH /nodes/{nodeId}/settings. */
const updateNodeSettings: Handler = async (c) => {
  const owner = ownerOf(c);
  const p = NodeSettingsPatch.safeParse(c.body);
  if (!p.success) throw validationError(p.error);
  const merged = NodeSettings.safeParse({ ...owner.settings, ...p.data });
  if (!merged.success) throw validationError(merged.error);
  const saved = await c.deps.store.updateSettings(callerOf(c).sub, owner.nodeId, merged.data);
  if (saved === null) throw nodeNotFound();
  return ok(200, saved, c.req.requestId);
};

/** POST /nodes/{nodeId}/commands. The request body is never logged (passkey). */
const sendCommandHandler: Handler = async (c) => {
  const owner = ownerOf(c);
  const p = CommandRequest.safeParse(c.body);
  if (!p.success) throw validationError(p.error);
  const status = await sendCommand(c.deps, callerOf(c).sub, owner.nodeId, p.data);
  return ok(202, status, c.req.requestId);
};

/** GET /nodes/{nodeId}/commands. */
const listCommands: Handler = async (c) => {
  const owner = ownerOf(c);
  const items = await c.deps.store.listCommands(owner.nodeId, 50);
  const now = c.deps.now();
  return ok(200, { items: items.map((i) => commandStatusFromItem(i, now)) }, c.req.requestId);
};

/** GET /nodes/{nodeId}/commands/{cmdId}. */
const getCommand: Handler = async (c) => {
  const owner = ownerOf(c);
  const id = CorrelationId.safeParse(c.params.cmdId);
  if (!id.success) throw validationError(id.error);
  // Keyed under the PATH node, which the caller owns: a command of another node (even
  // one the caller also owns) is simply not found here.
  const item = await c.deps.store.getCommand(owner.nodeId, id.data);
  if (item === null) throw new HttpError("not_found", "Command not found.");
  return ok(200, commandStatusFromItem(item, c.deps.now()), c.req.requestId);
};

/**
 * POST /assistant/chat: read-only assistant (assistant.ts). The request body is never
 * logged (it is the user's question).
 */
const assistantChat: Handler = async (c) =>
  ok(200, await answerQuestion(c.deps, callerOf(c).sub, c.body, c.req.requestId), c.req.requestId);

/** GET /health — no auth, no data. */
const getHealth: Handler = (c) =>
  Promise.resolve(ok(200, { status: "ok", version: c.deps.version }, c.req.requestId));

/** operationId → handler. The contract test proves this matches the shared route table. */
export const HANDLERS: Record<string, Handler> = {
  getHealth,
  listNodes,
  claimNode,
  getNode,
  releaseNode,
  getNodeHistory,
  getNodeSettings,
  updateNodeSettings,
  sendCommand: sendCommandHandler,
  listCommands,
  getCommand,
  assistantChat,
};
