#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * Build the D2L submission archive and prove it is clean.
 *
 *   npm run package:submission
 *
 * 1. `git archive HEAD` -> submission/AutoBrew.zip (only committed files, so
 *    node_modules, build output, and git-ignored secrets/ cannot get in).
 * 2. Scan every member with all rules, and additionally fail if any installed
 *    modules / build output / firmware binaries are inside.
 * 3. On any finding or error the zip is DELETED so a dirty archive can never
 *    be uploaded by mistake.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { main as scanMain } from "./cli.ts";
import { git, gitTopLevel } from "./git.ts";

/** Repo-relative output path of the archive. */
export const SUBMISSION_ZIP = "submission/AutoBrew.zip";

/** Build + scan; returns the process exit code. */
export async function main(cwd: string = process.cwd()): Promise<number> {
  const root = gitTopLevel(cwd);
  if (!root) {
    process.stderr.write("package:submission: not inside a git repository\n");
    return 2;
  }
  const out = join(root, SUBMISSION_ZIP);
  try {
    if (git(root, ["status", "--porcelain"]).trim() !== "") {
      process.stderr.write(
        "package:submission: warning: working tree has uncommitted changes; the archive contains HEAD only.\n",
      );
    }
    mkdirSync(join(root, "submission"), { recursive: true });
    rmSync(out, { force: true });
    git(root, ["archive", "--format=zip", "--prefix=AutoBrew/", "-o", out, "HEAD"]);
    const code = await scanMain(["zip", out, "--submission", "--root", root]);
    if (code !== 0) {
      rmSync(out, { force: true });
      process.stderr.write(
        `package:submission: FAILED (scan exit ${code}); ${SUBMISSION_ZIP} deleted.\n`,
      );
      return code;
    }
    const buf = readFileSync(out);
    const sha = createHash("sha256").update(buf).digest("hex");
    process.stdout.write(
      `package:submission: OK ${SUBMISSION_ZIP} (${buf.length} bytes, sha256 ${sha}) - scanned clean.\n`,
    );
    return 0;
  } catch (err) {
    if (existsSync(out)) rmSync(out, { force: true });
    process.stderr.write(`package:submission: error: ${(err as Error).message}\n`);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(resolve(process.cwd()));
}
