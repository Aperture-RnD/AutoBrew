// SPDX-License-Identifier: UNLICENSED
/**
 * In-memory ingest store with exactly the DynamoDB condition semantics (via the shared
 * `applyLatestPatch`). Used as the reference model in tests: the same event stream run
 * through this store and through DynamoDB Local must leave identical items.
 */
import {
  applyGatewayStatusPatch,
  applyLatestPatch,
  keys,
  type CommandItem,
  type CommandType,
  type GatewayEventItem,
  type GatewayStatusItem,
  type GatewayStatusPatch,
  type HistoryItem,
  type LatestItem,
  type LatestPatch,
} from "@autobrew/shared";
import {
  classifyFailedAck,
  type AckApplyResult,
  type CommandAckUpdate,
  type GatewayStatusWrite,
  type IngestStore,
} from "../../core/ingest.ts";

/** Pending command as the API would have stored it (only the fields ingest checks/sets). */
export type StoredCommand = Pick<CommandItem, "cmdId" | "nodeId" | "seq" | "status"> &
  Partial<CommandItem>;

/** Map-backed {@link IngestStore}. */
export class MemoryIngestStore implements IngestStore {
  readonly bindings = new Map<string, string>();
  readonly cmdSeq = new Map<string, number>();
  readonly history = new Map<string, HistoryItem>();
  readonly latest = new Map<string, LatestItem>();
  readonly commands = new Map<string, StoredCommand>();
  readonly gateways = new Map<string, GatewayStatusItem>();
  readonly gatewayEvents = new Map<string, GatewayEventItem>();

  /** @param bindings nodeId → gatewayId (NODE#id/META) */
  constructor(bindings: ReadonlyMap<string, string> = new Map()) {
    for (const [n, g] of bindings) this.bindings.set(n, g);
  }

  /** Records a pending command (what the API's sendCommand does before publishing). */
  addPendingCommand(c: { cmdId: string; nodeId: string; seq: number; type?: CommandType }): void {
    const k = keys.nodeCommand(c.nodeId, c.cmdId).sk;
    if (!this.commands.has(`${c.nodeId}/${k}`))
      this.commands.set(`${c.nodeId}/${k}`, { ...c, status: "pending" });
  }

  /** See {@link IngestStore.getBinding}. */
  getBinding(nodeId: string): Promise<{ gatewayId: string } | null> {
    const g = this.bindings.get(nodeId);
    return Promise.resolve(g === undefined ? null : { gatewayId: g });
  }

  /** See {@link IngestStore.putHistory} (`attribute_not_exists(sk)`). */
  putHistory(item: HistoryItem): Promise<"written" | "duplicate"> {
    const k = `${item.pk}/${item.sk}`;
    if (this.history.has(k)) return Promise.resolve("duplicate");
    this.history.set(k, item);
    return Promise.resolve("written");
  }

  /** See {@link IngestStore.patchLatest} (shared `applyLatestPatch` = the DynamoDB condition). */
  patchLatest(
    ids: { nodeId: string; gatewayId: string },
    patch: LatestPatch,
  ): Promise<"applied" | "stale"> {
    const r = applyLatestPatch(this.latest.get(ids.nodeId), ids, patch);
    if (!r.applied) return Promise.resolve("stale");
    this.latest.set(ids.nodeId, { ...r.item, nodeId: ids.nodeId, gatewayId: ids.gatewayId });
    return Promise.resolve("applied");
  }

  /** See {@link IngestStore.raiseCmdSeq}. */
  raiseCmdSeq(nodeId: string, reportedSeq: number): Promise<void> {
    if (this.bindings.has(nodeId) && (this.cmdSeq.get(nodeId) ?? 0) < reportedSeq)
      this.cmdSeq.set(nodeId, reportedSeq);
    return Promise.resolve();
  }

  /** See {@link IngestStore.ackCommand} (`#status = pending AND seq = :seq`). */
  ackCommand(
    nodeId: string,
    cmdId: string,
    seq: number,
    update: CommandAckUpdate,
    allowedTypes?: readonly CommandType[],
  ): Promise<AckApplyResult> {
    const k = `${nodeId}/${keys.nodeCommand(nodeId, cmdId).sk}`;
    const c = this.commands.get(k);
    const typeOk =
      allowedTypes === undefined || (c?.type !== undefined && allowedTypes.includes(c.type));
    if (c?.status === "pending" && c.seq === seq && typeOk) {
      this.commands.set(k, { ...c, ...update });
      return Promise.resolve("applied");
    }
    return Promise.resolve(classifyFailedAck(c, seq, update, allowedTypes));
  }

  /** See {@link IngestStore.patchGatewayStatus} (shared `applyGatewayStatusPatch` = the DynamoDB conditions). */
  patchGatewayStatus(patch: GatewayStatusPatch): Promise<GatewayStatusWrite> {
    const r = applyGatewayStatusPatch(this.gateways.get(patch.gatewayId), patch);
    if (r.onlineApplied || r.detailApplied) this.gateways.set(patch.gatewayId, r.item);
    return Promise.resolve({
      onlineApplied: r.onlineApplied,
      detailApplied: r.detailApplied,
      transition: r.transition,
    });
  }

  /** See {@link IngestStore.putGatewayEvent} (`attribute_not_exists(sk)`). */
  putGatewayEvent(item: GatewayEventItem): Promise<"written" | "duplicate"> {
    const k = `${item.pk}/${item.sk}`;
    if (this.gatewayEvents.has(k)) return Promise.resolve("duplicate");
    this.gatewayEvents.set(k, item);
    return Promise.resolve("written");
  }
}
