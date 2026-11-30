// SPDX-License-Identifier: UNLICENSED
/**
 * Rule catalogue for the AutoBrew secret scanner.
 *
 * Secret-VALUE regexes come from tools/hooks/claude/redact.mjs (the single
 * source shared with session-log redaction and the Claude write-blocker). This
 * module only adds rules that make no sense as log redaction:
 *   - entropy-based detection of random-looking tokens near key-ish names,
 *   - policy rules (secret-ish VITE_* names, forbidden files, build output in
 *     the submission archive).
 */
import { RULES as SHARED_RULES } from "../../hooks/claude/redact.mjs";

/** A regex rule whose match (or capture group) is a secret value. */
export interface ContentRule {
  readonly id: string;
  readonly description: string;
  readonly re: RegExp;
  /** Capture group that holds the secret; whole match when undefined. */
  readonly secretGroup?: number | undefined;
}

/** Rules imported verbatim from redact.mjs. */
export const SHARED_CONTENT_RULES: readonly ContentRule[] = SHARED_RULES.map((r) => ({
  id: r.id,
  description: r.description,
  re: r.re,
  secretGroup: r.secretGroup,
}));

/**
 * Scanner-only policy rule: a VITE_* variable whose name suggests a secret.
 * Vite inlines every VITE_* value into the public JS bundle, so such a name is
 * a leak by construction (CLAUDE.md 1.1), whatever its value.
 */
export const viteEnvNameRule: ContentRule = {
  id: "vite-secret-env-name",
  description: "Secret-like VITE_* variable (Vite ships VITE_* values to every browser)",
  re: /\bVITE_[A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|PRIVATE|TOKEN|API_KEY|ACCESS_KEY|CLIENT_SECRET)[A-Z0-9_]*\b/g,
};

/** All regex content rules, in evaluation order. */
export const CONTENT_RULES: readonly ContentRule[] = [...SHARED_CONTENT_RULES, viteEnvNameRule];

/** Rule IDs that are not regex content rules. */
export const ENTROPY_RULE_ID = "high-entropy-string";
export const FORBIDDEN_FILE_RULE_ID = "forbidden-file";
export const ARCHIVE_BUILD_OUTPUT_RULE_ID = "archive-build-output";

/** Descriptions for every rule ID the scanner can emit (used by SARIF + allowlist validation). */
export const RULE_DESCRIPTIONS: ReadonlyMap<string, string> = new Map<string, string>([
  ...CONTENT_RULES.map((r): [string, string] => [r.id, r.description]),
  [ENTROPY_RULE_ID, "High-entropy token next to a key/secret/token-like name"],
  [
    FORBIDDEN_FILE_RULE_ID,
    "File type or name that must never be committed (keys, certs, .env, sdkconfig)",
  ],
  [ARCHIVE_BUILD_OUTPUT_RULE_ID, "Installed modules or build output inside the submission archive"],
]);

/** True when `id` is a rule the scanner knows. */
export function isKnownRule(id: string): boolean {
  return RULE_DESCRIPTIONS.has(id);
}

/**
 * Forbidden file names. Matched against the basename (case-insensitive) and,
 * for `secrets/`, against the repo-relative path.
 * Why both name and extension: .gitignore already ignores these, but a
 * `git add -f` or a renamed file must still be caught (defense in depth).
 */
const FORBIDDEN_BASENAME_PATTERNS: readonly RegExp[] = [
  /\.(?:pem|key|crt|cer|der|p12|pfx|jks|keystore|csr|srl|ppk|tfvars|secret|secrets)$/i,
  /-private\.pem\.key$/i,
  /-certificate\.pem\.crt$/i,
  /^\.env$/i,
  /^\.env\..+$/i,
  /^sdkconfig(?:\.old)?$/i,
  /^credentials(?:\.json)?$/i,
  /^cdk\.context\.json$/i,
  /^aws-exports\.js$/i,
  /^amplifyconfiguration\.json$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/i,
];

/** Reviewed, secret-free templates that share a forbidden-looking name. */
const FORBIDDEN_BASENAME_EXCEPTIONS: readonly RegExp[] = [/^\.env\.example$/i];

/**
 * Return a reason string if `relPath` (forward slashes, repo-relative) names a
 * file that must never be committed, otherwise undefined.
 */
export function forbiddenFileReason(relPath: string): string | undefined {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  // Everything under secrets/ except its README is local-only credentials.
  if (norm.startsWith("secrets/") && norm !== "secrets/README.md") {
    return "file under secrets/ (local credentials only)";
  }
  if (FORBIDDEN_BASENAME_EXCEPTIONS.some((re) => re.test(base))) return undefined;
  const hit = FORBIDDEN_BASENAME_PATTERNS.find((re) => re.test(base));
  return hit ? `forbidden file name/type (${base})` : undefined;
}

/**
 * Paths that must not appear in the submission archive: installed modules,
 * build output, and firmware binaries. Matched on any path segment.
 */
export function archiveBuildOutputReason(relPath: string): string | undefined {
  const norm = relPath.replace(/\\/g, "/");
  const segments = norm.split("/");
  const dirHit = segments
    .slice(0, -1)
    .find((s) =>
      [
        "node_modules",
        "dist",
        "build",
        "cdk.out",
        "coverage",
        ".vite",
        ".git",
        "submission",
        "twister-out",
      ].includes(s),
    );
  if (dirHit) return `build output / installed modules (${dirHit}/)`;
  const base = segments.at(-1) ?? "";
  if (/\.(?:bin|hex|elf|uf2|map|tsbuildinfo|zip)$/i.test(base)) return `build artifact (${base})`;
  return undefined;
}
