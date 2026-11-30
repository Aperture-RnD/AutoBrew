// SPDX-License-Identifier: UNLICENSED
/**
 * DynamoDB adapter for the API port (single table, ADR-0003 / ADR-0010 / ADR-0012). Each
 * method states its key and condition. Used against AWS and DynamoDB Local alike.
 * Least privilege in AWS: each route's Lambda role only gets the actions its methods use.
 */
import {
  BatchGetCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import {
  keys,
  type CommandItem,
  type GatewayStatusItem,
  type HistoryItem,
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
import { isConditionFailure, transactionCancelCodes } from "./dynamo-util.ts";

/** Rate-limit counter key (ADR-0012). IDs are validated sub/node IDs (no `#`). */
export function rateLimitKey(bucket: string, id: string, windowStartMs: number) {
  return { pk: `RL#${bucket}#${id}`, sk: `W#${String(windowStartMs)}` };
}

/** ApiStore over one DynamoDB table. */
export class DynamoApiStore implements ApiStore {
  private readonly db: DynamoDBDocumentClient;
  private readonly table: string;

  /** @param db document client @param table table name */
  constructor(db: DynamoDBDocumentClient, table: string) {
    this.db = db;
    this.table = table;
  }

  /** GetItem USER#sub/NODE#id (consistent: a just-claimed node is visible at once). */
  async getOwnership(sub: string, nodeId: string): Promise<OwnershipItem | null> {
    const r = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: keys.ownership(sub, nodeId),
        ConsistentRead: true,
      }),
    );
    return (r.Item as OwnershipItem | undefined) ?? null;
  }

  /** Query pk = USER#sub AND begins_with(sk, NODE#). */
  async listOwnerships(sub: string, limit: number): Promise<OwnershipItem[]> {
    const r = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "pk = :p AND begins_with(sk, :s)",
        ExpressionAttributeValues: { ":p": `USER#${sub}`, ":s": keys.userNodesPrefix },
        Limit: limit,
      }),
    );
    return (r.Items ?? []) as OwnershipItem[];
  }

  /** GetItem NODE#id/LATEST. */
  async getLatest(nodeId: string): Promise<LatestItem | null> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: keys.nodeLatest(nodeId) }),
    );
    return (r.Item as LatestItem | undefined) ?? null;
  }

  /** BatchGetItem of NODE#id/LATEST (≤ 100 keys; unprocessed keys retried once each round). */
  async batchGetLatest(nodeIds: readonly string[]): Promise<Map<string, LatestItem>> {
    const out = new Map<string, LatestItem>();
    let pending: Record<string, unknown>[] = nodeIds.slice(0, 100).map((n) => keys.nodeLatest(n));
    for (let round = 0; pending.length > 0 && round < 5; round++) {
      const r = await this.db.send(
        new BatchGetCommand({ RequestItems: { [this.table]: { Keys: pending } } }),
      );
      for (const it of (r.Responses?.[this.table] ?? []) as LatestItem[]) out.set(it.nodeId, it);
      pending = (r.UnprocessedKeys?.[this.table]?.Keys ?? []) as Record<string, unknown>[];
    }
    return out;
  }

  /** GetItem NODE#id/META (consistent). */
  async getMeta(nodeId: string): Promise<NodeMetaItem | null> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: keys.nodeMeta(nodeId), ConsistentRead: true }),
    );
    return (r.Item as NodeMetaItem | undefined) ?? null;
  }

  /**
   * TransactWrite:
   *  - Update META SET ownerSub = :sub, claimedAt — condition `attribute_exists(pk) AND
   *    (attribute_not_exists(ownerSub) OR ownerSub = :sub)`
   *  - Put USER#sub/NODE#id — condition `attribute_not_exists(pk)`
   * On cancellation, the reasons tell unknown/other-owner/already-owned apart.
   */
  async claimNode(sub: string, nodeId: string, edge: OwnershipItem): Promise<ClaimResult> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.table,
                Key: keys.nodeMeta(nodeId),
                UpdateExpression: "SET ownerSub = :s, claimedAt = :t",
                ConditionExpression:
                  "attribute_exists(pk) AND (attribute_not_exists(ownerSub) OR ownerSub = :s)",
                ExpressionAttributeValues: { ":s": sub, ":t": edge.claimedAt },
              },
            },
            {
              Put: {
                TableName: this.table,
                Item: edge,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
          ],
        }),
      );
      return "claimed";
    } catch (err) {
      const codes = transactionCancelCodes(err);
      if (codes === null) throw err;
      if (codes[0] === "ConditionalCheckFailed") {
        const meta = await this.getMeta(nodeId);
        return meta === null ? "unknown_node" : "owned_by_other";
      }
      if (codes[1] === "ConditionalCheckFailed") return "already_owned";
      throw err;
    }
  }

  /**
   * TransactWrite: Delete USER#sub/NODE#id (`attribute_exists(pk)`) + Update META REMOVE
   * ownerSub, claimedAt (`ownerSub = :sub`). False if `sub` doesn't own the node.
   */
  async releaseNode(sub: string, nodeId: string): Promise<boolean> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: this.table,
                Key: keys.ownership(sub, nodeId),
                ConditionExpression: "attribute_exists(pk)",
              },
            },
            {
              Update: {
                TableName: this.table,
                Key: keys.nodeMeta(nodeId),
                UpdateExpression: "REMOVE ownerSub, claimedAt",
                ConditionExpression: "ownerSub = :s",
                ExpressionAttributeValues: { ":s": sub },
              },
            },
          ],
        }),
      );
      return true;
    } catch (err) {
      if (transactionCancelCodes(err) !== null) return false;
      throw err;
    }
  }

  /** UpdateItem SET settings on USER#sub/NODE#id, condition `attribute_exists(pk)`. */
  async updateSettings(
    sub: string,
    nodeId: string,
    settings: NodeSettings,
  ): Promise<NodeSettings | null> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: keys.ownership(sub, nodeId),
          UpdateExpression: "SET settings = :s",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":s": settings },
        }),
      );
      return settings;
    } catch (err) {
      if (isConditionFailure(err)) return null;
      throw err;
    }
  }

  /** Query pk = NODE#id AND sk BETWEEN :from AND :to (ascending), optional src filter. */
  async queryHistory(
    nodeId: string,
    q: { fromSk: string; toSk: string; afterSk?: string; limit: number; src?: HistorySource },
  ): Promise<HistoryPageResult> {
    const pk = keys.nodeMeta(nodeId).pk;
    const r = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "pk = :p AND sk BETWEEN :f AND :t",
        ...(q.src === undefined
          ? {}
          : { FilterExpression: "#src = :src", ExpressionAttributeNames: { "#src": "src" } }),
        ExpressionAttributeValues: {
          ":p": pk,
          ":f": q.fromSk,
          ":t": q.toSk,
          ...(q.src === undefined ? {} : { ":src": q.src }),
        },
        ...(q.afterSk === undefined ? {} : { ExclusiveStartKey: { pk, sk: q.afterSk } }),
        Limit: q.limit,
        ScanIndexForward: true,
      }),
    );
    const last = r.LastEvaluatedKey as { sk?: string } | undefined;
    return { items: (r.Items ?? []) as HistoryItem[], lastSk: last?.sk ?? null };
  }

  /** UpdateItem META ADD cmdSeq 1, condition `attribute_exists(pk)`, returns the new value. */
  async nextCommandSeq(nodeId: string): Promise<number | null> {
    try {
      const r = await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: keys.nodeMeta(nodeId),
          UpdateExpression: "ADD cmdSeq :one",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":one": 1 },
          ReturnValues: "UPDATED_NEW",
        }),
      );
      const v = (r.Attributes as { cmdSeq?: unknown } | undefined)?.cmdSeq;
      return typeof v === "number" ? v : null;
    } catch (err) {
      if (isConditionFailure(err)) return null;
      throw err;
    }
  }

  /** PutItem CMD#, condition `attribute_not_exists(sk)` (UUIDv7 collisions are a bug). */
  async putCommand(item: CommandItem): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: item,
        ConditionExpression: "attribute_not_exists(sk)",
      }),
    );
  }

  /** UpdateItem CMD# SET status = rejected, reason = internal — only while `pending`. */
  async failCommand(nodeId: string, cmdId: string, atIso: string): Promise<void> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: keys.nodeCommand(nodeId, cmdId),
          UpdateExpression: "SET #st = :r, #rs = :i, ackedAt = :t",
          ConditionExpression: "#st = :p",
          ExpressionAttributeNames: { "#st": "status", "#rs": "reason" },
          ExpressionAttributeValues: {
            ":r": "rejected",
            ":i": "internal",
            ":t": atIso,
            ":p": "pending",
          },
        }),
      );
    } catch (err) {
      if (!isConditionFailure(err)) throw err; // an ack won the race: keep it
    }
  }

  /** GetItem NODE#id/CMD#cmdId (consistent: polled right after an ack). */
  async getCommand(nodeId: string, cmdId: string): Promise<CommandItem | null> {
    const r = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: keys.nodeCommand(nodeId, cmdId),
        ConsistentRead: true,
      }),
    );
    return (r.Item as CommandItem | undefined) ?? null;
  }

  /** Query pk = NODE#id AND begins_with(sk, CMD#), descending (UUIDv7 = time order). */
  async listCommands(nodeId: string, limit: number): Promise<CommandItem[]> {
    const r = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "pk = :p AND begins_with(sk, :c)",
        ExpressionAttributeValues: { ":p": keys.nodeMeta(nodeId).pk, ":c": keys.commandPrefix },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (r.Items ?? []) as CommandItem[];
  }

  /** GetItem GW#id/STATUS. */
  async getGatewayStatus(gatewayId: string): Promise<GatewayStatusItem | null> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: keys.gatewayStatus(gatewayId) }),
    );
    return (r.Item as GatewayStatusItem | undefined) ?? null;
  }

  /**
   * UpdateItem RL#bucket#id / W#windowStart: ADD count 1, SET ttl — condition
   * `attribute_not_exists(count) OR count < :limit`. Atomic, so concurrent requests can't
   * exceed the limit.
   */
  async consumeRateLimit(
    bucket: string,
    id: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitResult> {
    const start = Math.floor(nowMs / windowMs) * windowMs;
    const retryAfterS = Math.ceil((start + windowMs - nowMs) / 1000);
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: rateLimitKey(bucket, id, start),
          UpdateExpression: "ADD #c :one SET #ttl = :ttl",
          ConditionExpression: "attribute_not_exists(#c) OR #c < :limit",
          ExpressionAttributeNames: { "#c": "count", "#ttl": "ttl" },
          ExpressionAttributeValues: {
            ":one": 1,
            ":limit": limit,
            ":ttl": Math.floor((start + windowMs) / 1000) + 86_400,
          },
        }),
      );
      return { allowed: true, retryAfterS };
    } catch (err) {
      if (isConditionFailure(err)) return { allowed: false, retryAfterS };
      throw err;
    }
  }
}
