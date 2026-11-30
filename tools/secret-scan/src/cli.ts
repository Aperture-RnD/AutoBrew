#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * AutoBrew secret scanner CLI (offline, zero runtime dependencies).
 *
 *   node tools/secret-scan/src/cli.ts <target> [options]
 *
 * Targets:
 *   tree                 working tree (respects .gitignore) + staged content   [default]
 *   staged               staged (index) content only - used by pre-commit
 *   history [revs...]    added lines + paths + messages of git history (default --all)
 *   artifacts            web/dist, cloud/cdk.out, firmware .bin/.hex/.elf/.uf2 images
 *   zip <file>           a ZIP archive (add --submission to also forbid build output)
 *   files <paths...>     specific files on disk
 *
 * Options:
 *   --sarif <file>       also write SARIF 2.1.0 (GitHub code scanning)
 *   --allowlist <file>   reviewed allowlist (default tools/secret-scan/allowlist.json)
 *   --root <dir>         repository root (default: git top-level of the cwd)
 *   --submission         (zip) fail on node_modules / build output inside the archive
 *   --quiet              print only findings and errors
 *
 * Exit codes: 0 clean, 1 findings, 2 usage/configuration/scan error.
 * Findings show rule, location, a MASKED preview and a fingerprint - never the secret.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { applyAllowlist, loadAllowlist } from "./allowlist.ts";
import { normPath, scanBytes, uniqueFindings } from "./findings.ts";
import { gitTopLevel } from "./git.ts";
import { formatTable, toSarif } from "./report.ts";
import {
  scanArtifacts,
  scanHistory,
  scanStaged,
  scanTree,
  scanZipFile,
  type ScanResult,
} from "./targets.ts";

export const VERSION = "0.1.0";

/** Output sinks (injectable for tests). */
export interface CliIo {
  out(s: string): void;
  err(s: string): void;
}

const defaultIo: CliIo = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
};

/** Parsed command line. */
interface Args {
  target: string;
  positional: string[];
  sarif?: string;
  allowlist?: string;
  root?: string;
  submission: boolean;
  quiet: boolean;
}

/** Parse argv (without node + script). Throws on unknown options. */
export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { target: "tree", positional: [], submission: false, quiet: false };
  let targetSet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      return v;
    };
    if (a === "--sarif") args.sarif = value();
    else if (a === "--allowlist") args.allowlist = value();
    else if (a === "--root") args.root = value();
    else if (a === "--submission") args.submission = true;
    else if (a === "--quiet") args.quiet = true;
    else if (a === "-h" || a === "--help") args.target = "help";
    else if (!targetSet && !a.startsWith("-")) {
      args.target = a;
      targetSet = true;
    } else if (targetSet && args.target === "history")
      args.positional.push(a); // git revs may start with "-"
    else if (a.startsWith("-")) throw new UsageError(`unknown option ${a}`);
    else args.positional.push(a);
  }
  return args;
}

/** Bad command line. */
export class UsageError extends Error {
  override name = "UsageError";
}

/** Run the requested target. */
async function runTarget(args: Args, root: string): Promise<ScanResult> {
  switch (args.target) {
    case "tree":
      return scanTree(root);
    case "staged":
      return scanStaged(root);
    case "history":
      return scanHistory(root, args.positional.length > 0 ? args.positional : ["--all"]);
    case "artifacts":
      return scanArtifacts(root);
    case "zip": {
      const file = args.positional[0];
      if (!file) throw new UsageError("zip needs a file");
      return scanZipFile(resolve(file), {
        forbidBuildOutput: args.submission,
        displayName: normPath(file),
      });
    }
    case "files": {
      if (args.positional.length === 0) throw new UsageError("files needs at least one path");
      const findings = args.positional.flatMap((p) => {
        const abs = resolve(p);
        return scanBytes(
          { path: normPath(relative(root, abs)), source: "file" },
          readFileSync(abs),
        );
      });
      return { findings: uniqueFindings(findings), warnings: [], scanned: args.positional.length };
    }
    default:
      throw new UsageError(`unknown target "${args.target}"`);
  }
}

/** Print usage (the header comment of this file is the reference). */
function usage(io: CliIo): void {
  io.out(
    "usage: secret-scan [tree|staged|history [revs...]|artifacts|log|zip <file> [--submission]|files <paths...>]\n" +
      "                   [--sarif <file>] [--allowlist <file>] [--root <dir>] [--quiet]",
  );
}

/** CLI entry point; returns the process exit code. */
export async function main(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.err(`secret-scan: ${(err as Error).message}`);
    usage(io);
    return 2;
  }
  if (args.target === "help") {
    usage(io);
    return 0;
  }
  const root = resolve(args.root ?? gitTopLevel(process.cwd()) ?? process.cwd());
  try {
    const allowlistFile = resolve(args.allowlist ?? join(root, "tools/secret-scan/allowlist.json"));
    const allow = loadAllowlist(allowlistFile);
    const result = await runTarget(args, root);
    const { kept, suppressed } = applyAllowlist(result.findings, allow);

    if (args.sarif) {
      mkdirSync(dirname(resolve(args.sarif)), { recursive: true });
      writeFileSync(
        resolve(args.sarif),
        `${JSON.stringify(toSarif(kept, VERSION), null, 2)}\n`,
        "utf8",
      );
    }
    if (!args.quiet) for (const w of result.warnings) io.err(`secret-scan: warning: ${w}`);
    const summary =
      `secret-scan [${args.target}]: scanned ${result.scanned} item(s); ` +
      `${kept.length} finding(s), ${suppressed.length} allowlisted.`;
    if (kept.length > 0) {
      io.err(formatTable(kept));
      io.err(summary);
      io.err(
        "secret-scan: BLOCKED. If any finding is a real secret: stop, rotate it first, then remove it.\n" +
          "             If it is a false positive, add a reviewed entry to tools/secret-scan/allowlist.json\n" +
          "             (path + rule + fingerprint + justification).",
      );
      return 1;
    }
    if (!args.quiet) io.out(summary);
    return 0;
  } catch (err) {
    // Fail closed: an error means "not verified clean", never "clean".
    io.err(`secret-scan: error: ${(err as Error).message}`);
    return 2;
  }
}

// Run when executed directly (not when imported by tests or hooks).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
