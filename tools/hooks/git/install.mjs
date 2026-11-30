#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * `npm run hooks:install`: point git at the versioned hooks in tools/hooks/git.
 *
 * core.hooksPath is set to a RELATIVE path, which git resolves against the
 * root of whichever working tree runs the hook, so every clone/worktree uses
 * its own checked-out copy of the hooks (they are reviewed like any code).
 * Idempotent; prints the resulting setting.
 */
import { spawnSync } from "node:child_process";

const HOOKS_PATH = "tools/hooks/git";

/** Run git with array args (no shell) and return trimmed stdout. */
function git(args) {
  const r = spawnSync("git", args, { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) {
    process.stderr.write(
      `hooks:install: git ${args.join(" ")} failed: ${(r.stderr || "").trim()}\n`,
    );
    process.exit(1);
  }
  return r.stdout.trim();
}

git(["rev-parse", "--show-toplevel"]); // fails clearly outside a repo
git(["config", "core.hooksPath", HOOKS_PATH]);
process.stdout.write(
  `hooks:install: core.hooksPath = ${git(["config", "--get", "core.hooksPath"])}\n` +
    "  pre-commit  -> scan staged content (tools/secret-scan)\n" +
    "  commit-msg  -> Conventional Commits + no secrets in messages\n" +
    "  pre-push    -> scan commits being pushed\n",
);
