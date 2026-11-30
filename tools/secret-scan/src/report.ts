// SPDX-License-Identifier: UNLICENSED
/**
 * Output formats: a human-readable table and SARIF 2.1.0 for GitHub code
 * scanning. Both use only masked previews and fingerprints.
 */
import type { Finding } from "./findings.ts";
import { RULE_DESCRIPTIONS } from "./rules.ts";

/** "path:line:col", "path@0xOFFSET", or "path", prefixed by container/commit. */
export function formatLocation(f: Finding): string {
  let loc = f.path;
  if (f.line !== undefined) loc += `:${f.line}${f.column !== undefined ? `:${f.column}` : ""}`;
  else if (f.offset !== undefined) loc += `@0x${f.offset.toString(16)}`;
  if (f.container) loc = `${f.container}!${loc}`;
  if (f.commit) loc = `${f.commit.slice(0, 12)}:${loc}`;
  return loc;
}

/** Render findings as an aligned plain-text table. */
export function formatTable(findings: readonly Finding[]): string {
  if (findings.length === 0) return "";
  const rows = findings.map((f) => [f.ruleId, formatLocation(f), f.preview, f.fingerprint]);
  const header = ["RULE", "LOCATION", "PREVIEW (masked)", "FINGERPRINT"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmt = (r: readonly string[]): string =>
    r
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [fmt(header), fmt(widths.map((w) => "-".repeat(w))), ...rows.map(fmt)].join("\n");
}

/** SARIF 2.1.0 log for GitHub code scanning (upload-sarif). */
export function toSarif(findings: readonly Finding[], toolVersion: string): object {
  const ruleIds = [...RULE_DESCRIPTIONS.keys()];
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "autobrew-secret-scan",
            version: toolVersion,
            rules: ruleIds.map((id) => ({
              id,
              name: id,
              shortDescription: { text: RULE_DESCRIPTIONS.get(id) ?? id },
              defaultConfiguration: { level: "error" },
              properties: { tags: ["security", "secret"], "security-severity": "9.0" },
            })),
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          ruleIndex: ruleIds.indexOf(f.ruleId),
          level: "error",
          message: {
            text:
              `${RULE_DESCRIPTIONS.get(f.ruleId) ?? f.ruleId}: ${f.preview}` +
              (f.commit ? ` (in commit ${f.commit})` : "") +
              (f.container ? ` (inside ${f.container})` : ""),
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.container ?? f.path },
                region: {
                  startLine: f.container ? 1 : (f.line ?? 1),
                  ...(f.column ? { startColumn: f.column } : {}),
                },
              },
            },
          ],
          partialFingerprints: { "secretFingerprint/v1": f.fingerprint },
          properties: { source: f.source, ...(f.commit ? { commit: f.commit } : {}) },
        })),
      },
    ],
  };
}
