// SPDX-License-Identifier: UNLICENSED
/**
 * Finding model shared by all scan targets, plus helpers that turn file bytes
 * into findings (content rules, entropy, forbidden names, binaries).
 */
import { toScannable } from "./binary.ts";
import { detectInText, fingerprint, type TextFinding } from "./detect.ts";
import {
  ARCHIVE_BUILD_OUTPUT_RULE_ID,
  FORBIDDEN_FILE_RULE_ID,
  archiveBuildOutputReason,
  forbiddenFileReason,
} from "./rules.ts";

/** A reportable finding. Contains no raw secret material. */
export interface Finding {
  readonly ruleId: string;
  /** Repo-relative path with forward slashes (allowlist key). */
  readonly path: string;
  /** 1-based line for text; undefined for binaries / whole-file findings. */
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  /** Byte offset inside a binary image. */
  readonly offset?: number | undefined;
  /** Where it was found: tree, staged, history, artifact, zip, text. */
  readonly source: string;
  /** Commit SHA for history findings. */
  readonly commit?: string | undefined;
  /** Container file (e.g. the zip) when `path` is a member of it. */
  readonly container?: string | undefined;
  readonly preview: string;
  readonly fingerprint: string;
}

/** Context attached to findings from one file. */
export interface FileContext {
  readonly path: string;
  readonly source: string;
  readonly commit?: string | undefined;
  readonly container?: string | undefined;
}

/** Normalize a path to forward slashes without a leading "./". */
export function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Attach file context to text findings. */
export function fromText(
  ctx: FileContext,
  found: readonly TextFinding[],
  lineMap?: (line: number) => number,
): Finding[] {
  return found.map((f) => ({
    ruleId: f.ruleId,
    path: ctx.path,
    line: lineMap ? lineMap(f.line) : f.line,
    column: f.column,
    source: ctx.source,
    commit: ctx.commit,
    container: ctx.container,
    preview: f.preview,
    fingerprint: f.fingerprint,
  }));
}

/** Forbidden-file finding for a path, if any. */
export function checkPathName(ctx: FileContext): Finding[] {
  const reason = forbiddenFileReason(ctx.path);
  if (!reason) return [];
  return [
    {
      ruleId: FORBIDDEN_FILE_RULE_ID,
      path: ctx.path,
      source: ctx.source,
      commit: ctx.commit,
      container: ctx.container,
      preview: reason,
      fingerprint: fingerprint(FORBIDDEN_FILE_RULE_ID, ctx.path),
    },
  ];
}

/** Build-output-in-archive finding for a path, if any. */
export function checkArchivePath(ctx: FileContext): Finding[] {
  const reason = archiveBuildOutputReason(ctx.path);
  if (!reason) return [];
  return [
    {
      ruleId: ARCHIVE_BUILD_OUTPUT_RULE_ID,
      path: ctx.path,
      source: ctx.source,
      container: ctx.container,
      preview: reason,
      fingerprint: fingerprint(ARCHIVE_BUILD_OUTPUT_RULE_ID, ctx.path),
    },
  ];
}

/**
 * Scan one file's bytes: name check + content (text or extracted strings).
 */
export function scanBytes(ctx: FileContext, buf: Uint8Array): Finding[] {
  const out = checkPathName(ctx);
  // Built output gets the artifact context (machine-generated names are not secrets).
  const dopts = ctx.source === "artifact" ? ({ context: "artifact" } as const) : {};
  const s = toScannable(ctx.path, buf);
  if (s.kind === "text" && ctx.source === "artifact" && ctx.path.endsWith(".map")) {
    out.push(...scanSourceMap(ctx, s.text));
  } else if (s.kind === "text") {
    out.push(...fromText(ctx, detectInText(s.text, dopts)));
  } else if (s.runs.length > 0) {
    // One run per line; map the reported line back to the run's byte offset.
    const text = s.runs.map((r) => r.text).join("\n");
    for (const f of detectInText(text, dopts)) {
      out.push({
        ruleId: f.ruleId,
        path: ctx.path,
        offset: s.runs[f.line - 1]?.offset,
        source: ctx.source,
        commit: ctx.commit,
        container: ctx.container,
        preview: f.preview,
        fingerprint: f.fingerprint,
      });
    }
  }
  return out;
}

/**
 * A source map is JSON whose `mappings`/`names` are encoded positions and identifiers, and
 * whose `sourcesContent` holds the ORIGINAL sources as JSON strings (escaped newlines, so
 * line-based rules misread them). Scan each embedded source as real text, reported as
 * `<map>!/<source>` with its own line numbers. Third-party sources (`node_modules/`) are
 * skipped here because their compiled form is in the bundle next to the map, which is
 * scanned in full; our own sources are scanned in both places. Anything that isn't a
 * well-formed map is scanned as plain text (fail safe: never skipped).
 */
export function scanSourceMap(ctx: FileContext, text: string): Finding[] {
  let map: { sources?: unknown; sourcesContent?: unknown };
  try {
    map = JSON.parse(text) as typeof map;
  } catch {
    return fromText(ctx, detectInText(text, { context: "artifact" }));
  }
  const sources = Array.isArray(map.sources) ? (map.sources as unknown[]) : [];
  const contents = Array.isArray(map.sourcesContent) ? (map.sourcesContent as unknown[]) : null;
  if (contents === null || contents.length !== sources.length) {
    return fromText(ctx, detectInText(text, { context: "artifact" }));
  }
  const out: Finding[] = [];
  contents.forEach((content, i) => {
    const src = typeof sources[i] === "string" ? normPath(sources[i]) : `#${String(i)}`;
    if (typeof content !== "string" || /(?:^|\/)node_modules\//.test(src)) return;
    const sub = { ...ctx, path: `${ctx.path}!/${src.replace(/^(?:\.\.\/)+/, "")}` };
    out.push(...fromText(sub, detectInText(content, { context: "artifact" })));
  });
  return out;
}

/** Remove duplicate findings (same rule, path, location, fingerprint, commit). */
export function uniqueFindings(list: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  return list.filter((f) => {
    const k = [
      f.ruleId,
      f.path,
      f.line,
      f.offset,
      f.fingerprint,
      f.commit ?? "",
      f.container ?? "",
    ].join("\0");
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
