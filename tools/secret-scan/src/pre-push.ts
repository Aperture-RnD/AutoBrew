#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * git pre-push hook logic: scan the history that is about to leave this
 * machine. git feeds one line per pushed ref on stdin:
 *   <local ref> <local sha> <remote ref> <remote sha>
 * We scan only commits the remote does not have yet.
 */
import { pathToFileURL } from "node:url";
import { main as scanMain } from "./cli.ts";

const ZERO = /^0+$/;

/**
 * Translate pre-push stdin into git-log revision argument lists, one per ref.
 * Deletions push no content and are skipped.
 */
export function revRangesFromPrePush(stdin: string): string[][] {
  const ranges: string[][] = [];
  for (const line of stdin.split(/\r?\n/)) {
    const [, localSha, , remoteSha] = line.trim().split(/\s+/);
    if (!localSha || !remoteSha || ZERO.test(localSha)) continue;
    // New branch on the remote: everything reachable that no remote-tracking ref has.
    if (ZERO.test(remoteSha)) ranges.push([localSha, "--not", "--remotes"]);
    else ranges.push([`${remoteSha}..${localSha}`]);
  }
  return ranges;
}

/** Read all of stdin (empty when stdin is a TTY). */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += String(chunk);
  return data;
}

/** Hook entry point; returns the worst exit code across all pushed refs. */
export async function main(): Promise<number> {
  const ranges = revRangesFromPrePush(await readStdin());
  let worst = 0;
  for (const revs of ranges) {
    // If the remote sha is unknown locally (someone else pushed), fall back to
    // scanning everything not on any remote: slower, never less safe.
    const code = await scanMain(["history", ...revs]);
    const retry =
      code === 2 && revs.length === 1
        ? await scanMain(["history", revs[0]?.split("..")[1] ?? "HEAD", "--not", "--remotes"])
        : code;
    worst = Math.max(worst, retry);
  }
  if (worst !== 0)
    process.stderr.write("pre-push: push blocked by secret scan (see findings above).\n");
  return worst;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
