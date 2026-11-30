// SPDX-License-Identifier: UNLICENSED
/**
 * Small DynamoDB helpers shared by the ingest and API adapters (AWS SDK v3 document
 * client). Used against AWS DynamoDB and DynamoDB Local alike.
 */
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";

/** True for the SDK's "condition not met" error (an expected outcome, not a failure). */
export function isConditionFailure(err: unknown): boolean {
  return (
    err instanceof ConditionalCheckFailedException ||
    (err as { name?: string } | null)?.name === "ConditionalCheckFailedException"
  );
}

/** Cancellation reason codes of a cancelled TransactWrite, or null for other errors. */
export function transactionCancelCodes(err: unknown): (string | undefined)[] | null {
  const e = err as { name?: string; CancellationReasons?: { Code?: string }[] } | null;
  if (e?.name !== "TransactionCanceledException") return null;
  return (e.CancellationReasons ?? []).map((r) => r.Code);
}

/**
 * Builds `SET #a0 = :v0, #a1 = :v1, ...` for `attrs`, using placeholders for every name
 * (several attribute names, e.g. `ts`, `status`, are DynamoDB reserved words).
 * `prefix` keeps placeholders unique when two SET lists share one request.
 */
export function buildSet(
  attrs: Record<string, unknown>,
  prefix = "",
): {
  expr: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const parts: string[] = [];
  Object.entries(attrs)
    .filter(([, v]) => v !== undefined)
    .forEach(([k, v], i) => {
      const n = `#${prefix}a${String(i)}`;
      const val = `:${prefix}v${String(i)}`;
      names[n] = k;
      values[val] = v;
      parts.push(`${n} = ${val}`);
    });
  return { expr: `SET ${parts.join(", ")}`, names, values };
}
