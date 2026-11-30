// SPDX-License-Identifier: UNLICENSED
/**
 * Claude Code PreToolUse guard for Write / Edit / MultiEdit / NotebookEdit.
 *
 * Why: the cheapest place to stop a leak is before the secret is ever written
 * to disk. If the content an agent is about to write matches any scanner rule,
 * the hook exits 2 and Claude Code blocks the tool call, showing our (masked)
 * reason to the model so it can fix the content.
 *
 * Wired up by tools/hooks/claude/block-secrets.mjs (registered in
 * .claude/settings.json).
 */
import { join, relative, resolve } from "node:path";
import { applyAllowlist, loadAllowlist } from "./allowlist.ts";
import { detectInText } from "./detect.ts";
import { fromText, normPath } from "./findings.ts";
import { formatLocation } from "./report.ts";

/** The subset of the PreToolUse payload we use. */
export interface PreToolUseInput {
  readonly hook_event_name?: string;
  readonly tool_name?: string;
  readonly tool_input?: Record<string, unknown>;
  readonly cwd?: string;
}

/** Decision returned to the wrapper script. */
export interface HookDecision {
  /** 0 = allow, 2 = block (Claude Code convention). */
  readonly exitCode: 0 | 2;
  readonly message: string;
}

/** Pull every string the tool would write out of its input. */
export function contentToWrite(toolName: string, input: Record<string, unknown>): string[] {
  const str = (v: unknown): string[] => (typeof v === "string" ? [v] : []);
  switch (toolName) {
    case "Write":
      return str(input.content);
    case "Edit":
      return str(input.new_string);
    case "MultiEdit":
      return Array.isArray(input.edits)
        ? input.edits.flatMap((e: unknown) =>
            e && typeof e === "object" ? str((e as Record<string, unknown>).new_string) : [],
          )
        : [];
    case "NotebookEdit":
      return str(input.new_source);
    default:
      return [];
  }
}

/**
 * Decide whether to allow a tool call. Findings already approved in the
 * reviewed allowlist (same path + rule + fingerprint) are allowed.
 */
export function decide(payload: PreToolUseInput, projectDir: string): HookDecision {
  const tool = payload.tool_name ?? "";
  const input = payload.tool_input ?? {};
  const texts = contentToWrite(tool, input);
  if (texts.length === 0) return { exitCode: 0, message: "" };

  const rawTarget = input.file_path ?? input.notebook_path;
  const target = typeof rawTarget === "string" ? rawTarget : "<unknown>";
  const rel = normPath(relative(projectDir, resolve(projectDir, target)));
  const findings = texts.flatMap((t) =>
    fromText({ path: rel, source: "claude-write" }, detectInText(t)),
  );
  const { kept } = applyAllowlist(
    findings,
    loadAllowlist(join(projectDir, "tools/secret-scan/allowlist.json")),
  );
  if (kept.length === 0) return { exitCode: 0, message: "" };

  const lines = kept.map(
    (f) => `  - ${f.ruleId} at ${formatLocation(f)}: ${f.preview} [fingerprint ${f.fingerprint}]`,
  );
  return {
    exitCode: 2,
    message:
      `block-secrets: refused ${tool} to ${rel}: the content looks like it contains a secret.\n` +
      `${lines.join("\n")}\n` +
      "Never write credentials into the repo (CLAUDE.md 1.1). Use a placeholder such as <YOUR_TOKEN>, " +
      "read the value at runtime from secrets/ or AWS Secrets Manager, or generate fake test secrets at runtime. " +
      "If this is a false positive, ask the user to add a reviewed entry to tools/secret-scan/allowlist.json.",
  };
}

/**
 * Parse raw stdin and decide. Unparseable input is allowed with a warning
 * (it cannot be a Write we understand); scanner failures BLOCK (fail closed).
 */
export function runHook(rawStdin: string, projectDir: string): HookDecision {
  let payload: PreToolUseInput;
  try {
    payload = JSON.parse(rawStdin) as PreToolUseInput;
  } catch {
    return {
      exitCode: 0,
      message: "block-secrets: warning: could not parse hook input; not scanned",
    };
  }
  try {
    return decide(payload, projectDir);
  } catch (err) {
    return {
      exitCode: 2,
      message: `block-secrets: scanner error, blocking to be safe: ${(err as Error).message}`,
    };
  }
}
