// SPDX-License-Identifier: UNLICENSED
/**
 * Dead-letter entries for rejected device messages — shared by the AWS ingest Lambda (SQS
 * DLQ) and the local rule-bridge (JSONL file).
 *
 * Payloads are attacker-controlled, so entries are bounded and sanitized: a SHA-256 and
 * length of the full payload, plus a short preview that is (a) truncated, (b) passed
 * through the project's secret redactor (tools/hooks/claude/redact.mjs) in case a device
 * or tester ever sends something credential-like.
 */
import { createHash } from "node:crypto";
import { redact } from "../../../tools/hooks/claude/redact.mjs";
import type { DlqReason, InboundMessage } from "./ingest.ts";

/** Bytes of payload kept as a preview. */
export const PREVIEW_BYTES = 512;

/** One DLQ record. */
export interface DlqEntry {
  at: string;
  reason: DlqReason;
  detail: string[];
  topic: string;
  gatewayId?: string;
  nodeId?: string;
  kind?: string;
  payloadBytes: number;
  payloadSha256: string;
  payloadPreview: string;
}

/** Where rejected messages go. */
export interface DeadLetterSink {
  send(entry: DlqEntry): void | Promise<void>;
}

/** Builds a bounded, redacted DLQ entry for a rejected message. */
export function toDlqEntry(
  msg: InboundMessage,
  rej: { reason: DlqReason; detail: string[]; gatewayId?: string; nodeId?: string; kind?: string },
): DlqEntry {
  const preview = Buffer.from(msg.payload.subarray(0, PREVIEW_BYTES)).toString("utf8");
  return {
    at: new Date(msg.receivedAtMs).toISOString(),
    reason: rej.reason,
    detail: rej.detail.map((d) => redact(d).text),
    topic: redact(msg.topic.slice(0, 256)).text,
    ...(rej.gatewayId === undefined ? {} : { gatewayId: rej.gatewayId }),
    ...(rej.nodeId === undefined ? {} : { nodeId: rej.nodeId }),
    ...(rej.kind === undefined ? {} : { kind: rej.kind }),
    payloadBytes: msg.payload.byteLength,
    payloadSha256: createHash("sha256").update(msg.payload).digest("hex"),
    // Redact first (the cut must not split a secret into an unrecognizable prefix), then bound.
    payloadPreview: redact(preview).text.slice(0, PREVIEW_BYTES),
  };
}

/** In-memory sink for tests. */
export class MemoryDeadLetterSink implements DeadLetterSink {
  readonly entries: DlqEntry[] = [];
  /** Records the entry. */
  send(entry: DlqEntry): void {
    this.entries.push(entry);
  }
}
