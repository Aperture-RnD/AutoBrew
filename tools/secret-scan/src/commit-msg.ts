#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * git commit-msg hook logic: enforce Conventional Commits 1.0 on the header
 * and refuse messages that contain secrets (commit messages are permanent and
 * public once pushed).
 *
 *   node tools/secret-scan/src/commit-msg.ts <path-to-COMMIT_EDITMSG>
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { detectInText } from "./detect.ts";

/** Conventional Commit types accepted by this repo. */
export const COMMIT_TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
];

const HEADER = new RegExp(
  `^(?:${COMMIT_TYPES.join("|")})(?:\\([a-z0-9][a-z0-9._/-]*\\))?!?: \\S.*$`,
);
const MAX_HEADER = 100;

/** Strip git comment lines (default commit.cleanup) and trailing blank lines. */
export function cleanMessage(raw: string): string {
  const cut = raw.indexOf("# ------------------------ >8 ------------------------");
  const body = cut >= 0 ? raw.slice(0, cut) : raw;
  return body
    .split(/\r?\n/)
    .filter((l) => !l.startsWith("#"))
    .join("\n")
    .trim();
}

/** Return a list of problems with a commit message (empty = OK). */
export function checkCommitMessage(raw: string): string[] {
  const msg = cleanMessage(raw);
  const problems: string[] = [];
  const header = msg.split("\n")[0] ?? "";
  // Messages git generates itself, and autosquash markers, are exempt from the format.
  const exempt = /^(?:Merge |Revert "|(?:fixup|squash|amend)! )/.test(header);
  if (!exempt) {
    if (!HEADER.test(header)) {
      problems.push(
        `header "${header}" is not a Conventional Commit.\n` +
          `  Expected: <type>(<optional scope>)!: <description>\n` +
          `  Types: ${COMMIT_TYPES.join(", ")}\n` +
          `  Example: feat(gateway): buffer readings in flash while offline`,
      );
    }
    if (header.length > MAX_HEADER)
      problems.push(`header is ${header.length} chars (max ${MAX_HEADER})`);
    const second = msg.split("\n")[1];
    if (second !== undefined && second.trim() !== "")
      problems.push("leave a blank line between the header and the body");
  }
  for (const f of detectInText(msg)) {
    problems.push(`possible secret in commit message (line ${f.line}, ${f.ruleId}): ${f.preview}`);
  }
  return problems;
}

/** Hook entry point; returns the exit code. */
export function main(argv: readonly string[]): number {
  const file = argv[0];
  if (!file) {
    process.stderr.write("commit-msg: missing message file argument\n");
    return 2;
  }
  const problems = checkCommitMessage(readFileSync(file, "utf8"));
  if (problems.length === 0) return 0;
  process.stderr.write(
    `commit-msg: commit rejected:\n${problems.map((p) => `- ${p}`).join("\n")}\n`,
  );
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
