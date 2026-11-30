# Phase 2A — Secret scanning tooling & CI

**Status:** done and merged to main (2026-10-22, merge 237efc4). Not verified locally: gitleaks and actionlint (not installed). The workflow is schema-checked with action-validator instead.

## Goal
Make it mechanically hard to leak a credential: a tested local scanner, git hooks, a
Claude Code write-blocker, and CI — all running offline and on Windows/macOS/Linux.

## Must read
`CLAUDE.md` §1 and §5 · `docs/PLAN.md` "Credential-leak tooling" · `.gitignore` ·
`secrets/README.md` · `tools/hooks/claude/redact.mjs` (existing rule set to reuse).

## Owned paths
`tools/secret-scan/` · `tools/hooks/git/` · `tools/hooks/claude/block-secrets.mjs` ·
`.gitleaks.toml` · `.github/` · root `package.json` (create: npm workspaces root + scripts) ·
`.claude/settings.json` (only to register the PreToolUse blocker).

## Tasks
1. Root `package.json` (private, npm workspaces placeholder for `shared`, `cloud`, `web`,
   `tools/*`), `engines.node >=24`, scripts: `scan:secrets`, `scan:history`, `scan:artifacts`,
   `hooks:install`, `package:submission`.
2. `tools/secret-scan/` (TypeScript, strict, zero network, minimal deps):
   - Rules: import/extend `redact.mjs` RULES; add Shannon-entropy detection for
     long base64/hex strings near key-ish names; forbidden filenames/extensions
     (`*.pem`, `*.key`, `sdkconfig`, `.env*`, IoT cert names); AWS account IDs in ARNs.
   - Targets: working tree (respecting `.gitignore` + always including staged files),
     full git history (`git log -p`), built artifacts (`web/dist`, `cloud/cdk.out`),
     firmware binaries (printable-strings extraction from `.bin/.hex/.elf`),
     and a given archive (`.zip`).
   - Reviewed allowlist file `tools/secret-scan/allowlist.json` (path + rule + fingerprint +
     justification; no wildcards).
   - Output: human table + SARIF (for GitHub code scanning); non-zero exit on findings.
     **Never print the full secret** — show rule, file:line, and a masked preview.
   - Vitest suite: fake secrets **generated at runtime** (no realistic literals in source);
     cases for every rule, entropy, allowlist, binary strings, zip scanning, masking.
3. `.gitleaks.toml`: extend default rules with custom ones mirroring ours; pin the gitleaks
   version in CI. Document optional local install (`winget install gitleaks`) — scanner
   must not require it.
4. Git hooks in `tools/hooks/git/` (`pre-commit`: scan staged; `commit-msg`: Conventional
   Commits check; `pre-push`: scan history range). `npm run hooks:install` sets
   `core.hooksPath`.
5. `tools/hooks/claude/block-secrets.mjs`: PreToolUse hook on `Write|Edit|MultiEdit` that
   denies content matching rules (exit 2 with a clear reason). Register in settings.
6. `package:submission`: `git archive HEAD` → `submission/AutoBrew.zip`, then scan it;
   fail if any finding or any `node_modules`/build output is inside.
7. `.github/workflows/ci.yml` (pinned action SHAs, `permissions: contents: read`):
   secret scan + gitleaks, lint/test for workspaces, `npm audit --audit-level=high`,
   Semgrep (`p/owasp-top-ten`, `p/secrets`), SARIF upload. `.github/dependabot.yml` for npm
   + GitHub Actions. Placeholders for firmware/cdk-nag jobs to be filled by later phases.

## Standards
NIST SSDF PS.1/PW.7, OWASP ASVS V14, pinned versions, least-privilege CI tokens.

## Definition of done / Verification
- `npm test -w tools/secret-scan` passes.
- Seed a runtime-generated fake key in a temp file, `git add` it → `pre-commit` blocks;
  remove → passes.
- `npm run scan:secrets` and `npm run scan:history` are clean on the repo.
- Claude Write of a fake key is denied by `block-secrets.mjs` (test with a JSON stdin fixture).
- `npm run package:submission` produces a scanned zip.
- If `actionlint` is unavailable, validate workflow YAML with a schema check and note it.

## Report back
Files added, rules list, test results, any gaps (e.g., gitleaks not installed locally).
