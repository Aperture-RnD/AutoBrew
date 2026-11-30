// SPDX-License-Identifier: UNLICENSED
/**
 * Local bootstrap of the AutoBrew single table (ADR-0003, docs/architecture.md §6):
 * keys pk/sk (S), sparse GSI1 (gsi1pk/gsi1sk, META items only), TTL attribute `ttl`.
 * Phase 2D's CDK data stack must declare the same shape (plus KMS CMK + PITR, which
 * DynamoDB Local doesn't model).
 */
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ResourceNotFoundException,
  UpdateTimeToLiveCommand,
  type CreateTableCommandInput,
} from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

/** Name of the gateway → nodes index. */
export const GSI1 = "GSI1";

/** CreateTable input for `tableName` (on-demand billing, as in AWS). */
export function tableDefinition(tableName: string): CreateTableCommandInput {
  return {
    TableName: tableName,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [
      { AttributeName: "pk", AttributeType: "S" },
      { AttributeName: "sk", AttributeType: "S" },
      { AttributeName: "gsi1pk", AttributeType: "S" },
      { AttributeName: "gsi1sk", AttributeType: "S" },
    ],
    KeySchema: [
      { AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: GSI1,
        KeySchema: [
          { AttributeName: "gsi1pk", KeyType: "HASH" },
          { AttributeName: "gsi1sk", KeyType: "RANGE" },
        ],
        // Keys only: callers GetItem META for details, so the index stays small.
        Projection: { ProjectionType: "KEYS_ONLY" },
      },
    ],
  };
}

/** True if the table exists. */
export async function tableExists(db: DynamoDBDocumentClient, tableName: string): Promise<boolean> {
  try {
    await db.send(new DescribeTableCommand({ TableName: tableName }));
    return true;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return false;
    throw err;
  }
}

/** Creates the table (+ TTL) if missing. Returns whether it was created. Idempotent. */
export async function ensureTable(db: DynamoDBDocumentClient, tableName: string): Promise<boolean> {
  if (await tableExists(db, tableName)) return false;
  await db.send(new CreateTableCommand(tableDefinition(tableName)));
  // DynamoDB Local accepts the TTL setting (it doesn't expire items, which is fine locally).
  await db.send(
    new UpdateTimeToLiveCommand({
      TableName: tableName,
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
    }),
  );
  return true;
}

/** Drops the table if present (used by tests and `local:seed -- --recreate`). */
export async function dropTable(db: DynamoDBDocumentClient, tableName: string): Promise<void> {
  if (await tableExists(db, tableName))
    await db.send(new DeleteTableCommand({ TableName: tableName }));
}
