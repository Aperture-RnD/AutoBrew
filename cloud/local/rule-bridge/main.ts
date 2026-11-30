#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * `npm run local:bridge` — runs the rule-bridge in the foreground until Ctrl+C.
 * Requires the stack (`npm run local:up`): broker on 8883, DynamoDB Local on 8000, and the
 * table created by the seed step.
 */
import { localDocClient } from "../lib/dynamo.ts";
import { localEnv } from "../lib/env.ts";
import { tableExists } from "../table/table.ts";
import { jsonLogger, startRuleBridge } from "./bridge.ts";
import { DEFAULT_DLQ_PATH, FileDeadLetterSink } from "./dlq.ts";
import { DynamoIngestStore } from "../../lambdas/adapters/aws/dynamo-ingest-store.ts";

/** Starts the bridge and wires shutdown signals. */
async function main(): Promise<void> {
  const db = localDocClient();
  if (!(await tableExists(db, localEnv.tableName))) {
    throw new Error(`table ${localEnv.tableName} not found; run: npm run local:seed`);
  }
  const dlq = new FileDeadLetterSink(DEFAULT_DLQ_PATH);
  const bridge = await startRuleBridge({
    store: new DynamoIngestStore(db, localEnv.tableName),
    dlq,
  });
  jsonLogger("info", "rule-bridge running", { table: localEnv.tableName, dlq: dlq.path });
  const shutdown = (): void => {
    jsonLogger("info", "stopping", { stats: bridge.stats });
    void bridge.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err: unknown) => {
  jsonLogger("error", "fatal", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
