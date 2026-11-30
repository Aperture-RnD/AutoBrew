// SPDX-License-Identifier: UNLICENSED
/**
 * In-memory ApiStore for unit tests. It EXTENDS the in-memory ingest store, so one object
 * plays the whole table: the API writes a pending CMD#, the ingest core resolves it from
 * a simulated ack, and the API reads the result — the full command round trip without
 * containers. Conditions mirror dynamo-api-store.ts.
 */
import {
  keys,
  type CommandItem,
  type GatewayStatusItem,
  type HistorySource,
  type LatestItem,
  type NodeMetaItem,
  type NodeSettings,
  type OwnershipItem,
} from "@autobrew/shared";
import type {
  ApiStore,
  ClaimResult,
  HistoryPageResult,
  RateLimitResult,
} from "../../core/ports.ts";
import { MemoryIngestStore } from "./memory-ingest-store.ts";

/** Map-backed ApiStore + IngestStore. */
export class MemoryApiStore extends MemoryIngestStore implements ApiStore {
  readonly meta = new Map<string, NodeMetaItem>();
  readonly owners = new Map<string, OwnershipItem>();
  readonly rate = new Map<string, number>();

  /** Provisions a node (what the provisioning tool writes). */
  provision(m: NodeMetaItem): void {
    this.meta.set(m.nodeId, m);
    this.bindings.set(m.nodeId, m.gatewayId);
  }

  /** See {@link ApiStore.getOwnership}. */
  getOwnership(sub: string, nodeId: string): Promise<OwnershipItem | null> {
    return Promise.resolve(this.owners.get(`${sub}/${nodeId}`) ?? null);
  }

  /** See {@link ApiStore.listOwnerships}. */
  listOwnerships(sub: string, limit: number): Promise<OwnershipItem[]> {
    const pk = `USER#${sub}`;
    const items = [...this.owners.values()]
      .filter((o) => o.pk === pk)
      .sort((a, b) => (a.sk < b.sk ? -1 : 1));
    return Promise.resolve(items.slice(0, limit));
  }

  /** See {@link ApiStore.getLatest}. */
  getLatest(nodeId: string): Promise<LatestItem | null> {
    return Promise.resolve(this.latest.get(nodeId) ?? null);
  }

  /** See {@link ApiStore.batchGetLatest}. */
  batchGetLatest(nodeIds: readonly string[]): Promise<Map<string, LatestItem>> {
    const m = new Map<string, LatestItem>();
    for (const n of nodeIds) {
      const l = this.latest.get(n);
      if (l) m.set(n, l);
    }
    return Promise.resolve(m);
  }

  /** See {@link ApiStore.getMeta} (with the live cmdSeq counter). */
  getMeta(nodeId: string): Promise<NodeMetaItem | null> {
    const m = this.meta.get(nodeId);
    return Promise.resolve(
      m === undefined ? null : { ...m, cmdSeq: this.cmdSeq.get(nodeId) ?? m.cmdSeq },
    );
  }

  /** See {@link ApiStore.claimNode}. */
  claimNode(sub: string, nodeId: string, edge: OwnershipItem): Promise<ClaimResult> {
    const m = this.meta.get(nodeId);
    if (m === undefined) return Promise.resolve("unknown_node");
    if (m.ownerSub !== undefined && m.ownerSub !== sub) return Promise.resolve("owned_by_other");
    if (this.owners.has(`${sub}/${nodeId}`)) return Promise.resolve("already_owned");
    this.meta.set(nodeId, { ...m, ownerSub: sub, claimedAt: edge.claimedAt });
    this.owners.set(`${sub}/${nodeId}`, edge);
    return Promise.resolve("claimed");
  }

  /** See {@link ApiStore.releaseNode}. */
  releaseNode(sub: string, nodeId: string): Promise<boolean> {
    const m = this.meta.get(nodeId);
    if (!this.owners.has(`${sub}/${nodeId}`) || m?.ownerSub !== sub) return Promise.resolve(false);
    this.owners.delete(`${sub}/${nodeId}`);
    const rest: NodeMetaItem = { ...m };
    delete rest.ownerSub;
    delete rest.claimedAt;
    this.meta.set(nodeId, rest);
    return Promise.resolve(true);
  }

  /** See {@link ApiStore.updateSettings}. */
  updateSettings(
    sub: string,
    nodeId: string,
    settings: NodeSettings,
  ): Promise<NodeSettings | null> {
    const o = this.owners.get(`${sub}/${nodeId}`);
    if (o === undefined) return Promise.resolve(null);
    this.owners.set(`${sub}/${nodeId}`, { ...o, settings });
    return Promise.resolve(settings);
  }

  /** See {@link ApiStore.queryHistory} (Limit before filter, like DynamoDB). */
  queryHistory(
    nodeId: string,
    q: { fromSk: string; toSk: string; afterSk?: string; limit: number; src?: HistorySource },
  ): Promise<HistoryPageResult> {
    const pk = keys.nodeMeta(nodeId).pk;
    const all = [...this.history.values()]
      .filter(
        (h) =>
          h.pk === pk &&
          h.sk >= q.fromSk &&
          h.sk <= q.toSk &&
          (q.afterSk === undefined || h.sk > q.afterSk),
      )
      .sort((a, b) => (a.sk < b.sk ? -1 : 1));
    const evaluated = all.slice(0, q.limit);
    const more = all.length > q.limit;
    return Promise.resolve({
      items: evaluated.filter((h) => q.src === undefined || h.src === q.src),
      lastSk: more ? (evaluated.at(-1)?.sk ?? null) : null,
    });
  }

  /** See {@link ApiStore.nextCommandSeq}. */
  nextCommandSeq(nodeId: string): Promise<number | null> {
    const m = this.meta.get(nodeId);
    if (m === undefined) return Promise.resolve(null);
    const next = (this.cmdSeq.get(nodeId) ?? m.cmdSeq) + 1;
    this.cmdSeq.set(nodeId, next);
    return Promise.resolve(next);
  }

  /** See {@link ApiStore.putCommand}. */
  putCommand(item: CommandItem): Promise<void> {
    const k = `${item.nodeId}/${item.sk}`;
    if (this.commands.has(k)) return Promise.reject(new Error("duplicate command"));
    this.commands.set(k, item);
    return Promise.resolve();
  }

  /** See {@link ApiStore.failCommand}. */
  failCommand(nodeId: string, cmdId: string, atIso: string): Promise<void> {
    const k = `${nodeId}/${keys.nodeCommand(nodeId, cmdId).sk}`;
    const c = this.commands.get(k);
    if (c?.status === "pending")
      this.commands.set(k, { ...c, status: "rejected", reason: "internal", ackedAt: atIso });
    return Promise.resolve();
  }

  /** See {@link ApiStore.getCommand}. */
  getCommand(nodeId: string, cmdId: string): Promise<CommandItem | null> {
    const c = this.commands.get(`${nodeId}/${keys.nodeCommand(nodeId, cmdId).sk}`);
    return Promise.resolve((c as CommandItem | undefined) ?? null);
  }

  /** See {@link ApiStore.listCommands}. */
  listCommands(nodeId: string, limit: number): Promise<CommandItem[]> {
    const items = [...this.commands.values()]
      .filter((c) => c.nodeId === nodeId)
      .sort((a, b) => (a.cmdId < b.cmdId ? 1 : -1)) as CommandItem[];
    return Promise.resolve(items.slice(0, limit));
  }

  /** See {@link ApiStore.getGatewayStatus}. */
  getGatewayStatus(gatewayId: string): Promise<GatewayStatusItem | null> {
    return Promise.resolve(this.gateways.get(gatewayId) ?? null);
  }

  /** See {@link ApiStore.consumeRateLimit}. */
  consumeRateLimit(
    bucket: string,
    id: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitResult> {
    const start = Math.floor(nowMs / windowMs) * windowMs;
    const k = `${bucket}#${id}#${String(start)}`;
    const n = this.rate.get(k) ?? 0;
    const retryAfterS = Math.ceil((start + windowMs - nowMs) / 1000);
    if (n >= limit) return Promise.resolve({ allowed: false, retryAfterS });
    this.rate.set(k, n + 1);
    return Promise.resolve({ allowed: true, retryAfterS });
  }
}
