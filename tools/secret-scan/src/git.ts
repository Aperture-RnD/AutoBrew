// SPDX-License-Identifier: UNLICENSED
/**
 * Thin, shell-free git helpers. Arguments are passed as arrays (no shell),
 * so paths and refs can never be interpreted as shell syntax.
 */
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

/** Raised when a git command fails; the CLI reports it and exits 2. */
export class GitError extends Error {
  override name = "GitError";
}

/** Run git synchronously and return stdout as a Buffer. */
export function gitBuffer(cwd: string, args: readonly string[]): Buffer {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    maxBuffer: 1024 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) throw new GitError(`git ${args[0] ?? ""}: ${r.error.message}`);
  if (r.status !== 0) {
    throw new GitError(`git ${args.join(" ")} failed: ${r.stderr.toString("utf8").trim()}`);
  }
  return r.stdout;
}

/** Run git synchronously and return stdout as UTF-8 text. */
export function git(cwd: string, args: readonly string[]): string {
  return gitBuffer(cwd, args).toString("utf8");
}

/** Split NUL-separated git output into non-empty records. */
export function splitZ(out: string): string[] {
  return out.split("\0").filter((s) => s.length > 0);
}

/** Absolute path of the repository's top-level directory, or undefined if not a repo. */
export function gitTopLevel(cwd: string): string | undefined {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, windowsHide: true });
  if (r.status !== 0) return undefined;
  return r.stdout.toString("utf8").trim();
}

/**
 * Stream stdout of a git command line by line (for `git log -p`, which can be
 * far larger than memory comfortably allows).
 */
export async function gitLines(
  cwd: string,
  args: readonly string[],
  onLine: (line: string) => void,
): Promise<void> {
  const child = spawn("git", ["-c", "core.quotePath=false", ...args], { cwd, windowsHide: true });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => (stderr += c));
  // Subscribe to exit BEFORE consuming stdout so a fast exit cannot be missed.
  const exited = new Promise<number>((res, rej) => {
    child.on("error", rej);
    child.on("close", (c) => {
      res(c ?? 1);
    });
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of rl) onLine(line);
  const code = await exited;
  if (code !== 0) throw new GitError(`git ${args.join(" ")} failed: ${stderr.trim()}`);
}
