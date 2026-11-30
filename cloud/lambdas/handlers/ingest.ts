// SPDX-License-Identifier: UNLICENSED
/**
 * Lambda entry points behind the IoT Rules (docs/architecture.md §5), both running the
 * SAME ingest core as the local rule-bridge:
 *
 *  - `handler` (uplink rules: telemetry, state, backfill, cmd/ack, status). Rule SQL:
 *      SELECT encode(*, 'base64') AS payloadB64, topic() AS topic, timestamp() AS brokerRxMs
 *    so the core sees the exact bytes (size cap, strict UTF-8, strict JSON) as locally.
 *    Gateway status runs in `lifecycle` mode: in AWS only IoT Core presence events set
 *    online/offline (ADR-0010).
 *  - `presenceHandler` (presence rule on `$aws/events/presence/+/+`): the online/offline
 *    source of truth.
 *
 * A rejected message is written to the SQS DLQ (bounded, redacted entry) and the
 * invocation SUCCEEDS (retrying bad input is pointless). A store error throws, so Lambda's
 * async retries run and, once exhausted, the on-failure destination (same DLQ) gets it.
 *
 * Config (non-secret, set by CDK): TABLE_NAME, DLQ_URL.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { DynamoIngestStore } from "../adapters/aws/dynamo-ingest-store.ts";
import { powertoolsLogger } from "../adapters/aws/logger.ts";
import { toDlqEntry } from "../core/dlq-entry.ts";
import {
  ingestMessage,
  ingestPresence,
  type IngestOutcome,
  type InboundMessage,
} from "../core/ingest.ts";

/** Shape the uplink rules deliver (validated: the Lambda doesn't trust its trigger either). */
export const RuleEvent = z.strictObject({
  // ≥ the 64 KiB wire cap in base64 so oversize payloads still reach the core's size check
  payloadB64: z
    .string()
    .max(200_000)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  topic: z.string().min(1).max(256),
  brokerRxMs: z.int().positive(),
});

/** Lazily built clients (one set per container). */
function env(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`missing env ${name}`);
  return v;
}
let deps: { store: DynamoIngestStore; sqs: SQSClient; dlqUrl: string } | undefined;
const getDeps = () =>
  (deps ??= {
    store: new DynamoIngestStore(
      DynamoDBDocumentClient.from(new DynamoDBClient({}), {
        marshallOptions: { removeUndefinedValues: true },
      }),
      env("TABLE_NAME"),
    ),
    sqs: new SQSClient({}),
    dlqUrl: env("DLQ_URL"),
  });
const log = powertoolsLogger("ingest");

/** Sends a rejection to the DLQ and logs IDs + reason only. */
async function deadLetter(
  msg: InboundMessage,
  outcome: Extract<IngestOutcome, { result: "rejected" }>,
): Promise<void> {
  const d = getDeps();
  await d.sqs.send(
    new SendMessageCommand({
      QueueUrl: d.dlqUrl,
      MessageBody: JSON.stringify(toDlqEntry(msg, outcome)),
    }),
  );
  log.warn("dead-lettered", {
    reason: outcome.reason,
    gatewayId: outcome.gatewayId,
    nodeId: outcome.nodeId,
    kind: outcome.kind,
  });
}

/** Uplink rule handler. */
export async function handler(event: unknown): Promise<void> {
  const e = RuleEvent.safeParse(event);
  if (!e.success) {
    const msg = {
      topic: "(invalid rule event)",
      payload: new Uint8Array(),
      receivedAtMs: Date.now(),
    };
    await deadLetter(msg, { result: "rejected", reason: "schema", detail: ["invalid rule event"] });
    return;
  }
  const msg: InboundMessage = {
    topic: e.data.topic,
    payload: Buffer.from(e.data.payloadB64, "base64"),
    receivedAtMs: e.data.brokerRxMs,
  };
  const outcome = await ingestMessage(msg, getDeps().store, { gatewayPresence: "lifecycle" });
  if (outcome.result === "rejected") await deadLetter(msg, outcome);
}

/** Presence rule handler (IoT Core lifecycle events). */
export async function presenceHandler(event: unknown): Promise<void> {
  const at = Date.now();
  const outcome = await ingestPresence(event, at, getDeps().store);
  if (outcome.result === "rejected") {
    const payload = Buffer.from(JSON.stringify(event ?? null).slice(0, 4096), "utf8");
    await deadLetter({ topic: "$aws/events/presence", payload, receivedAtMs: at }, outcome);
  }
}
