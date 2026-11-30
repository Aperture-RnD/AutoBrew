#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * `npm run local:seed -- [--rotate-claim-codes] [--no-history]` — idempotent seed of the
 * running local stack (see seed.ts). Safe to run repeatedly.
 */
import { parseArgs } from "node:util";
import { seed } from "./seed.ts";

const { values } = parseArgs({
  options: {
    "rotate-claim-codes": { type: "boolean", default: false },
    "no-history": { type: "boolean", default: false },
  },
  strict: true,
});

seed({ rotateClaimCodes: values["rotate-claim-codes"], history: !values["no-history"] }).catch(
  (err: unknown) => {
    const e = err as { name?: string; message?: string; code?: string };
    const hint =
      e.code === "ECONNREFUSED" || e.name === "TimeoutError"
        ? " (is the stack up? npm run local:up)"
        : "";
    console.error(`seed failed: ${e.name ?? "Error"}: ${e.message ?? String(err)}${hint}`);
    process.exit(1);
  },
);
