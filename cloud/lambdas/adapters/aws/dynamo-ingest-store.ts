// SPDX-License-Identifier: UNLICENSED
/**
 * DynamoDB adapter for the ingest port: turns the pure patches from shared/src/storage.ts
 * into conditional PutItem/UpdateItem calls. The condition expressions are the ones in
 * docs/architecture.md §6 — they are what keeps offline recovery and QoS 1 redelivery
 * safe, so change them only together with that table. Used by the AWS ingest/presence
 * Lambdas and (against DynamoDB Local) by the local rule-bridge and seed.
 */
import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import {
  epochMsToIso,
  keys,
  type CommandItem,
  type CommandType,
  type GatewayEventItem,
  type GatewayStatusPatch,
  type HistoryItem,
  type LatestPatch,
} from "@autobrew/shared";
import {
  classifyFailedAck,
  type AckApplyResult,
  type CommandAckUpdate,
  type GatewayStatusWrite,
  type IngestStore,
} from "../../core/ingest.ts";
import { buildSet, isConditionFailure } from "./dynamo-util.ts";

export { buildSet } from "./dynamo-util.ts";

/** Ingest store backed by one DynamoDB table. */
export class DynamoIngestStore implements IngestStore {
  private readonly db: DynamoDBDocumentClient;
  private readonly table: string;

  /** @param db document client (DynamoDB Local or AWS) @param table table name */
  constructor(db: DynamoDBDocumentClient, table: string) {
    this.db = db;
    this.table = table;
  }

  /** Strongly consistent read of the node's gateway binding. */
  async getBinding(nodeId: string): Promise<{ gatewayId: string } | null> {
    const r = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: keys.nodeMeta(nodeId),
        ConsistentRead: true,
        ProjectionExpression: "gatewayId",
      }),
    );
    const gw = (r.Item as { gatewayId?: unknown } | undefined)?.gatewayId;
    return typeof gw === "string" ? { gatewayId: gw } : null;
  }

  /** Idempotent history put: `attribute_not_exists(sk)`. */
  async putHistory(item: HistoryItem): Promise<"written" | "duplicate"> {
    return this.putOnce(item);
  }

  /** One LATEST group: `attribute_not_exists(g) OR g < :guard` (strictly newer wins). */
  async patchLatest(
    ids: { nodeId: string; gatewayId: string },
    patch: LatestPatch,
  ): Promise<"applied" | "stale"> {
    // nodeId/gatewayId always come from the verified topic + binding, never only the body.
    const set = buildSet({ ...patch.set, nodeId: ids.nodeId, gatewayId: ids.gatewayId });
    const ok = await this.conditionalUpdate({
      Key: keys.nodeLatest(ids.nodeId),
      UpdateExpression: set.expr,
      ConditionExpression: "attribute_not_exists(#g) OR #g < :guard",
      ExpressionAttributeNames: { ...set.names, "#g": patch.guardAttr },
      ExpressionAttributeValues: { ...set.values, ":guard": patch.guardValue },
    });
    return ok ? "applied" : "stale";
  }

  /** `META.cmdSeq = :r` only if the node exists and the stored counter is lower. */
  async raiseCmdSeq(nodeId: string, reportedSeq: number): Promise<void> {
    // Condition failure = already >= reported: nothing to do.
    await this.conditionalUpdate({
      Key: keys.nodeMeta(nodeId),
      UpdateExpression: "SET cmdSeq = :r",
      ConditionExpression: "attribute_exists(pk) AND cmdSeq < :r",
      ExpressionAttributeValues: { ":r": reportedSeq },
    });
  }

  /**
   * Resolves a pending command: `#status = :pending AND seq = :seq` (+ `#ty IN (...)` when
   * `allowedTypes` is set). On failure, one consistent read classifies it as a harmless
   * redelivery, a type mismatch, a conflict or unknown.
   */
  async ackCommand(
    nodeId: string,
    cmdId: string,
    seq: number,
    update: CommandAckUpdate,
    allowedTypes?: readonly CommandType[],
  ): Promise<AckApplyResult> {
    const key = keys.nodeCommand(nodeId, cmdId);
    const set = buildSet(update);
    const typeValues = Object.fromEntries(
      (allowedTypes ?? []).map((t, i) => [`:ty${String(i)}`, t]),
    );
    const typeCond =
      allowedTypes === undefined ? "" : ` AND #ty IN (${Object.keys(typeValues).join(", ")})`;
    const ok = await this.conditionalUpdate({
      Key: key,
      UpdateExpression: set.expr,
      ConditionExpression: `#st = :pending AND #sq = :seq${typeCond}`,
      ExpressionAttributeNames: {
        ...set.names,
        "#st": "status",
        "#sq": "seq",
        ...(allowedTypes === undefined ? {} : { "#ty": "type" }),
      },
      ExpressionAttributeValues: {
        ...set.values,
        ":pending": "pending",
        ":seq": seq,
        ...typeValues,
      },
    });
    if (ok) return "applied";
    const r = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: key,
        ConsistentRead: true,
        ProjectionExpression: "#st, #sq, #ty",
        ExpressionAttributeNames: { "#st": "status", "#sq": "seq", "#ty": "type" },
      }),
    );
    return classifyFailedAck(
      r.Item as (Pick<CommandItem, "status" | "seq"> & { type?: CommandType }) | undefined,
      seq,
      update,
      allowedTypes,
    );
  }

  /**
   * GW#<id>/STATUS. Online group in two attempts so `since` moves only on a transition:
   *  1. transition: `(attribute_not_exists(onlineTsMs) OR onlineTsMs < :ts) AND
   *     (attribute_not_exists(online) OR online <> :on)` → SET online, since, onlineTsMs…
   *  2. refresh (same value): `onlineTsMs < :ts AND online = :on` → SET onlineTsMs…
   *     (advancing the guard so a late, older opposite event can't flip the state).
   * Then the detail group under `attribute_not_exists(detailTsMs) OR detailTsMs < :ts`.
   */
  async patchGatewayStatus(patch: GatewayStatusPatch): Promise<GatewayStatusWrite> {
    const key = keys.gatewayStatus(patch.gatewayId);
    const lastSeenAt = epochMsToIso(patch.ingestedAtMs);
    const res: GatewayStatusWrite = {
      onlineApplied: false,
      detailApplied: false,
      transition: false,
    };
    if (patch.online !== null) {
      const o = patch.online;
      const common = {
        gatewayId: patch.gatewayId,
        onlineTsMs: o.tsMs,
        onlineSource: o.source,
        lastSeenAt,
      };
      const tx = buildSet({ ...common, online: o.value, since: epochMsToIso(o.tsMs) });
      res.transition = await this.conditionalUpdate({
        Key: key,
        UpdateExpression: tx.expr,
        ConditionExpression:
          "(attribute_not_exists(#ots) OR #ots < :ts) AND (attribute_not_exists(#on) OR #on <> :on)",
        ExpressionAttributeNames: { ...tx.names, "#ots": "onlineTsMs", "#on": "online" },
        ExpressionAttributeValues: { ...tx.values, ":ts": o.tsMs, ":on": o.value },
      });
      res.onlineApplied = res.transition;
      if (!res.transition) {
        const rf = buildSet(common);
        res.onlineApplied = await this.conditionalUpdate({
          Key: key,
          UpdateExpression: rf.expr,
          ConditionExpression: "#ots < :ts AND #on = :on",
          ExpressionAttributeNames: { ...rf.names, "#ots": "onlineTsMs", "#on": "online" },
          ExpressionAttributeValues: { ...rf.values, ":ts": o.tsMs, ":on": o.value },
        });
      }
    }
    if (patch.detail !== null) {
      const d = buildSet({
        ...patch.detail.set,
        gatewayId: patch.gatewayId,
        detailTsMs: patch.detail.tsMs,
        lastSeenAt,
      });
      res.detailApplied = await this.conditionalUpdate({
        Key: key,
        UpdateExpression: d.expr,
        ConditionExpression: "attribute_not_exists(#dts) OR #dts < :ts",
        ExpressionAttributeNames: { ...d.names, "#dts": "detailTsMs" },
        ExpressionAttributeValues: { ...d.values, ":ts": patch.detail.tsMs },
      });
    }
    return res;
  }

  /** GW#<id>/EV#<iso>: `attribute_not_exists(sk)` (a same-ms duplicate is stored once). */
  async putGatewayEvent(item: GatewayEventItem): Promise<"written" | "duplicate"> {
    return this.putOnce(item);
  }

  /** PutItem with `attribute_not_exists(sk)`. */
  private async putOnce(item: Record<string, unknown>): Promise<"written" | "duplicate"> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          ConditionExpression: "attribute_not_exists(sk)",
        }),
      );
      return "written";
    } catch (err) {
      if (isConditionFailure(err)) return "duplicate";
      throw err;
    }
  }

  /** UpdateItem; returns false if the condition failed, rethrows anything else. */
  private async conditionalUpdate(input: {
    Key: Record<string, string>;
    UpdateExpression: string;
    ConditionExpression: string;
    ExpressionAttributeNames?: Record<string, string>;
    ExpressionAttributeValues: Record<string, unknown>;
  }): Promise<boolean> {
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table, ...input }));
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }
}
