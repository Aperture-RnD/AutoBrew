// SPDX-License-Identifier: UNLICENSED
/**
 * Local dead-letter queue: the stand-in for the IoT Rule's SQS error action. Each
 * rejected message becomes one JSON line in `.docker-data/rule-bridge/dlq.jsonl`
 * (git-ignored), which tests and developers can inspect. Entries are built by the shared
 * `toDlqEntry` (bounded, redacted; lambdas/core/dlq-entry.ts). The file rotates at 10 MB.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { localEnv } from "../lib/env.ts";
import type { DeadLetterSink, DlqEntry } from "../../lambdas/core/dlq-entry.ts";

export {
  MemoryDeadLetterSink,
  PREVIEW_BYTES,
  toDlqEntry,
  type DeadLetterSink,
  type DlqEntry,
} from "../../lambdas/core/dlq-entry.ts";

/** Default DLQ file location. */
export const DEFAULT_DLQ_PATH = join(localEnv.dataDir, "rule-bridge", "dlq.jsonl");
/** Rotate the file beyond this size (keeps one previous generation, `.1`). */
export const MAX_DLQ_BYTES = 10 * 1024 * 1024;

/** Appends entries to a JSONL file, rotating at {@link MAX_DLQ_BYTES}. */
export class FileDeadLetterSink implements DeadLetterSink {
  readonly path: string;

  /** @param path JSONL file (parent dirs are created) */
  constructor(path: string = DEFAULT_DLQ_PATH) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
  }

  /** Writes one line synchronously (ordering + durability beat throughput locally). */
  send(entry: DlqEntry): void {
    if (existsSync(this.path) && statSync(this.path).size > MAX_DLQ_BYTES)
      renameSync(this.path, `${this.path}.1`);
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
  }
}
