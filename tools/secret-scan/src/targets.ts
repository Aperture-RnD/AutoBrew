// SPDX-License-Identifier: UNLICENSED
/**
 * Scan targets: working tree, staged index, git history, build artifacts,
 * specific files, and ZIP archives. Each returns findings plus warnings
 * (things we could not scan, which callers surface rather than hide).
 */
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { detectInText } from "./detect.ts";
import {
  checkArchivePath,
  checkPathName,
  fromText,
  normPath,
  scanBytes,
  uniqueFindings,
  type Finding,
} from "./findings.ts";
import { git, gitBuffer, gitLines, splitZ } from "./git.ts";
import { readZip } from "./zip.ts";

/** Result of one scan target. */
export interface ScanResult {
  readonly findings: Finding[];
  readonly warnings: string[];
  /** Number of files / commits / entries examined (for the summary line). */
  readonly scanned: number;
}

/** Files above this size are reported as a warning instead of being read. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** Read a working-tree file if it is a regular file within the size limit. */
function readRegular(abs: string, rel: string, warnings: string[]): Buffer | undefined {
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return undefined; // tracked but deleted from disk
  }
  if (!st.isFile()) return undefined; // symlinks, submodules, dirs
  if (st.size > MAX_FILE_BYTES) {
    warnings.push(`skipped ${rel}: larger than ${MAX_FILE_BYTES} bytes`);
    return undefined;
  }
  return readFileSync(abs);
}

/**
 * Staged changes: the INDEX content (what will actually be committed) of
 * every added/copied/modified/renamed path, plus a name check on each.
 */
export function scanStaged(root: string): ScanResult {
  const paths = splitZ(git(root, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]));
  const findings: Finding[] = [];
  for (const p of paths) {
    const blob = gitBuffer(root, ["show", `:${p}`]);
    findings.push(...scanBytes({ path: normPath(p), source: "staged" }, blob));
  }
  return { findings: uniqueFindings(findings), warnings: [], scanned: paths.length };
}

/**
 * Working tree: tracked + untracked-but-not-ignored files (so .gitignore is
 * respected), plus the staged index content, which can differ from disk.
 */
export function scanTree(root: string): ScanResult {
  const warnings: string[] = [];
  const findings: Finding[] = [];
  const paths = splitZ(
    git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"]),
  );
  for (const p of paths) {
    const buf = readRegular(join(root, p), p, warnings);
    if (buf) findings.push(...scanBytes({ path: normPath(p), source: "tree" }, buf));
  }
  const staged = scanStaged(root);
  return {
    findings: uniqueFindings([...findings, ...staged.findings]),
    warnings,
    scanned: paths.length,
  };
}

/** Undo git's C-style quoting of unusual paths ("a\tb", "\303\251"). */
export function unquoteGitPath(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"')) return p;
  const bytes: number[] = [];
  const body = p.slice(1, -1);
  const simple: Record<string, number> = {
    n: 10,
    t: 9,
    r: 13,
    '"': 34,
    "\\": 92,
    a: 7,
    b: 8,
    f: 12,
    v: 11,
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? "";
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Strip the "a/" or "b/" prefix from a diff path (after unquoting). */
function diffPath(raw: string): string | undefined {
  const p = unquoteGitPath(raw.trim());
  if (p === "/dev/null") return undefined;
  return p.replace(/^[ab]\//, "");
}

const COMMIT_MARK = "__AUTOBREW_SCAN_COMMIT__ ";
const ENDMSG_MARK = "__AUTOBREW_SCAN_ENDMSG__";

/**
 * Full git history (or a revision range): every ADDED line of every commit's
 * patch, every added path's name, and every commit message. Removed lines are
 * skipped because they were added (and scanned) in an earlier commit.
 *
 * @param revArgs git-log revision arguments, default ["--all"]
 */
export async function scanHistory(
  root: string,
  revArgs: readonly string[] = ["--all"],
): Promise<ScanResult> {
  const findings: Finding[] = [];
  let commit = "";
  let commits = 0;
  let state: "msg" | "header" | "hunk" = "header";
  let msgLines: string[] = [];
  let filePath: string | undefined;
  let headerPath: string | undefined;
  let sawPlusHeader = false;
  let added: { line: number; text: string }[] = [];
  let nextLine = 0;

  /** Scan accumulated added lines of the current file, mapping back to real line numbers. */
  const flushFile = (): void => {
    const path = sawPlusHeader ? filePath : headerPath;
    if (path) {
      const ctx = { path: normPath(path), source: "history", commit };
      findings.push(...checkPathName(ctx));
      if (added.length > 0) {
        const lines = added;
        const text = lines.map((l) => l.text).join("\n");
        findings.push(...fromText(ctx, detectInText(text), (n) => lines[n - 1]?.line ?? n));
      }
    }
    filePath = undefined;
    headerPath = undefined;
    sawPlusHeader = false;
    added = [];
  };

  /** Scan the commit message collected for the current commit. */
  const flushMsg = (): void => {
    if (msgLines.length > 0) {
      findings.push(
        ...fromText(
          { path: "<commit-message>", source: "history", commit },
          detectInText(msgLines.join("\n")),
        ),
      );
    }
    msgLines = [];
  };

  await gitLines(
    root,
    [
      "log",
      "-p",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "--no-textconv",
      "--unified=0",
      "--diff-merges=first-parent",
      `--format=${COMMIT_MARK}%H%n%B%n${ENDMSG_MARK}`,
      ...revArgs,
    ],
    (line) => {
      if (line.startsWith(COMMIT_MARK)) {
        flushFile();
        flushMsg();
        commit = line.slice(COMMIT_MARK.length).trim();
        commits += 1;
        state = "msg";
        return;
      }
      if (state === "msg") {
        if (line === ENDMSG_MARK) state = "header";
        else msgLines.push(line);
        return;
      }
      if (line.startsWith("diff --git ")) {
        flushFile();
        // Fallback path for patches without a "+++" line (empty or mode-only files).
        const idx = line.lastIndexOf(" b/");
        headerPath = idx >= 0 ? line.slice(idx + 3) : undefined;
        state = "header";
        return;
      }
      if (state === "header") {
        if (line.startsWith("+++ ")) {
          sawPlusHeader = true;
          filePath = diffPath(line.slice(4));
        } else if (line.startsWith("deleted file mode")) {
          headerPath = undefined; // deletions add nothing new
        } else if (line.startsWith("Binary files ")) {
          const m = /^Binary files (.+) and (.+) differ$/.exec(line);
          sawPlusHeader = true;
          filePath = m?.[2] ? diffPath(m[2]) : undefined;
        }
      }
      if (line.startsWith("@@")) {
        const m = /^@@+ (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? @@/.exec(line);
        nextLine = m?.[1] ? Number(m[1]) : 1;
        state = "hunk";
        return;
      }
      if (state === "hunk") {
        if (line.startsWith("+")) added.push({ line: nextLine++, text: line.slice(1) });
        else if (line.startsWith(" ")) nextLine++;
      }
    },
  );
  flushFile();
  flushMsg();
  return { findings: uniqueFindings(findings), warnings: [], scanned: commits };
}

/** Recursively list regular files under `dir` (relative to `root`), skipping node_modules/.git. */
function walk(root: string, dir: string, filter: (rel: string) => boolean = () => true): string[] {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const ent of readdirSync(abs, { recursive: true, withFileTypes: true })) {
    if (!ent.isFile()) continue;
    const rel = normPath(relative(root, join(ent.parentPath, ent.name)));
    if (/(?:^|\/)(?:node_modules|\.git)\//.test(rel)) continue;
    if (filter(rel)) out.push(rel);
  }
  return out;
}

/** Firmware image extensions whose printable strings are scanned. */
const FIRMWARE_IMAGE = /\.(?:bin|hex|elf|uf2)$/i;

/**
 * Built artifacts (git-ignored, so the tree scan never sees them): the web
 * bundle (catches VITE_* leaks), CDK output, and firmware images.
 */
export function scanArtifacts(root: string): ScanResult {
  const warnings: string[] = [];
  const findings: Finding[] = [];
  const targets: string[] = [];
  for (const dir of ["web/dist", "cloud/cdk.out"]) {
    if (existsSync(join(root, dir))) targets.push(...walk(root, dir));
    else warnings.push(`${dir}: not present (not built), skipped`);
  }
  const fw = walk(root, "firmware", (rel) => FIRMWARE_IMAGE.test(rel));
  if (fw.length === 0) warnings.push("firmware: no .bin/.hex/.elf/.uf2 images found, skipped");
  targets.push(...fw);
  for (const rel of targets) {
    const buf = readRegular(join(root, rel), rel, warnings);
    if (buf) findings.push(...scanBytes({ path: rel, source: "artifact" }, buf));
  }
  return { findings: uniqueFindings(findings), warnings, scanned: targets.length };
}

/** Options for {@link scanZip}. */
export interface ZipScanOptions {
  /** Flag node_modules/build output/binaries inside the archive (submission mode). */
  readonly forbidBuildOutput?: boolean;
  /** Display name for the archive in findings. */
  readonly displayName?: string;
}

/**
 * Scan every member of a ZIP archive. When all members share one top-level
 * folder (git archive --prefix=AutoBrew/), it is stripped so paths match the
 * repo-relative paths used by the allowlist.
 */
export function scanZip(zip: Buffer, opts: ZipScanOptions = {}): ScanResult {
  const entries = readZip(zip).filter((e) => !e.isDirectory);
  const first = entries[0]?.name.split("/")[0];
  const sharedPrefix =
    first !== undefined &&
    entries.length > 0 &&
    entries.every((e) => e.name.startsWith(`${first}/`))
      ? `${first}/`
      : "";
  const container = opts.displayName ?? "<zip>";
  const findings: Finding[] = [];
  for (const e of entries) {
    const ctx = { path: normPath(e.name.slice(sharedPrefix.length)), source: "zip", container };
    if (opts.forbidBuildOutput) findings.push(...checkArchivePath(ctx));
    findings.push(...scanBytes(ctx, e.data));
  }
  return { findings: uniqueFindings(findings), warnings: [], scanned: entries.length };
}

/** Scan a ZIP archive on disk. */
export function scanZipFile(file: string, opts: ZipScanOptions = {}): ScanResult {
  return scanZip(readFileSync(file), { displayName: normPath(file), ...opts });
}
