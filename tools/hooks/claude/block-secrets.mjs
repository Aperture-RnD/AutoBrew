#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * Claude Code PreToolUse hook (Write|Edit|MultiEdit|NotebookEdit): block any
 * write whose content matches the secret-scan rules.
 *
 * Exit 2 = block; Claude Code shows our stderr (masked findings) to the model.
 * Logic lives in tools/secret-scan/src/claude-hook.ts so it shares rules,
 * masking, and the reviewed allowlist with the scanner and git hooks.
 * Node >= 24 runs the .ts module directly (type stripping), so no build step.
 */
import { resolve, join } from "node:path";

const PROJECT_DIR = resolve(
  process.env.CLAUDE_PROJECT_DIR ?? join(import.meta.dirname, "..", "..", ".."),
);

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", async () => {
  try {
    const { runHook } = await import("../../secret-scan/src/claude-hook.ts");
    const { exitCode, message } = runHook(raw, PROJECT_DIR);
    if (message) process.stderr.write(`${message}\n`);
    process.exit(exitCode);
  } catch (err) {
    // Fail closed: if the scanner cannot load, do not let the write through silently.
    process.stderr.write(
      `block-secrets: cannot run scanner, blocking to be safe: ${err?.message ?? err}\n`,
    );
    process.exit(2);
  }
});
