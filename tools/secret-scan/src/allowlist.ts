// SPDX-License-Identifier: UNLICENSED
/**
 * Reviewed allowlist (tools/secret-scan/allowlist.json).
 *
 * Every suppression names an exact path, an exact rule, and the finding's
 * fingerprint, plus a human justification. No wildcards, no inline
 * "ignore" comments: a suppression is a reviewed change to one file.
 */
import { existsSync, readFileSync } from "node:fs";
import type { Finding } from "./findings.ts";
import { isKnownRule } from "./rules.ts";

/** One reviewed suppression. */
export interface AllowlistEntry {
  readonly path: string;
  readonly rule: string;
  readonly fingerprint: string;
  readonly justification: string;
}

/** Thrown when the allowlist is malformed; the CLI exits 2 (config error). */
export class AllowlistError extends Error {
  override name = "AllowlistError";
}

const ENTRY_KEYS = new Set(["path", "rule", "fingerprint", "justification"]);

/**
 * Validate parsed allowlist JSON. Rejects wildcards, unknown rules, unknown
 * fields, malformed fingerprints, and empty justifications.
 */
export function parseAllowlist(json: unknown): AllowlistEntry[] {
  if (
    typeof json !== "object" ||
    json === null ||
    !Array.isArray((json as { entries?: unknown }).entries)
  ) {
    throw new AllowlistError('allowlist must be an object with an "entries" array');
  }
  const entries = (json as { entries: unknown[] }).entries;
  return entries.map((e, i) => {
    const where = `allowlist entry #${i + 1}`;
    if (typeof e !== "object" || e === null)
      throw new AllowlistError(`${where}: must be an object`);
    for (const k of Object.keys(e))
      if (!ENTRY_KEYS.has(k)) throw new AllowlistError(`${where}: unknown field "${k}"`);
    const { path, rule, fingerprint, justification } = e as Record<string, unknown>;
    if (typeof path !== "string" || path.length === 0)
      throw new AllowlistError(`${where}: "path" is required`);
    if (/[*?[\]{}]/.test(path) || path.endsWith("/")) {
      throw new AllowlistError(`${where}: wildcards and directories are not allowed in "path"`);
    }
    if (path.includes("\\") || path.startsWith("./") || path.startsWith("/")) {
      throw new AllowlistError(`${where}: "path" must be repo-relative with forward slashes`);
    }
    if (typeof rule !== "string" || !isKnownRule(rule))
      throw new AllowlistError(`${where}: unknown rule "${String(rule)}"`);
    if (typeof fingerprint !== "string" || !/^[0-9a-f]{24}$/.test(fingerprint)) {
      throw new AllowlistError(
        `${where}: "fingerprint" must be the 24-hex fingerprint printed by the scanner`,
      );
    }
    if (typeof justification !== "string" || justification.trim().length < 15) {
      throw new AllowlistError(
        `${where}: "justification" must explain why this is not a secret (>= 15 chars)`,
      );
    }
    return { path, rule, fingerprint, justification };
  });
}

/** Load and validate an allowlist file; a missing file means "no suppressions". */
export function loadAllowlist(file: string): AllowlistEntry[] {
  if (!existsSync(file)) return [];
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new AllowlistError(`cannot parse ${file}: ${(err as Error).message}`);
  }
  return parseAllowlist(json);
}

/** Split findings into kept vs suppressed by exact (path, rule, fingerprint) match. */
export function applyAllowlist(
  findings: readonly Finding[],
  entries: readonly AllowlistEntry[],
): { kept: Finding[]; suppressed: Finding[] } {
  const keys = new Set(entries.map((e) => `${e.path}\0${e.rule}\0${e.fingerprint}`));
  const kept: Finding[] = [];
  const suppressed: Finding[] = [];
  for (const f of findings)
    (keys.has(`${f.path}\0${f.ruleId}\0${f.fingerprint}`) ? suppressed : kept).push(f);
  return { kept, suppressed };
}
