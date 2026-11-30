# tools/secret-scan — credential-leak prevention

An offline, zero-runtime-dependency secret scanner, plus the git hooks, the
Claude Code write blocker, and the CI jobs built on it. It does not need
gitleaks or network access. Node >= 24 runs the TypeScript sources directly
(type stripping), so there is no build step.

## Commands (from the repo root)

| Command                      | What it scans                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run scan:secrets`       | Working tree (respects `.gitignore`) **plus** staged index content                                                                                                  |
| `npm run scan:staged`        | Staged content only (what `pre-commit` runs)                                                                                                                        |
| `npm run scan:history`       | Every added line, added path, and commit message in `git log --all`                                                                                                 |
| `npm run scan:artifacts`     | `web/dist`, `cloud/cdk.out`, firmware `.bin/.hex/.elf/.uf2` (printable strings)                                                                                     |
| `npm run package:submission` | Builds `submission/AutoBrew.zip` with `git archive HEAD`, then scans it. Fails (and deletes the zip) on any finding or on any `node_modules`/build output inside it |
| `npm run hooks:install`      | Sets `core.hooksPath=tools/hooks/git` (pre-commit, commit-msg, pre-push)                                                                                            |

You can also call the CLI directly:
`node tools/secret-scan/src/cli.ts <tree|staged|history [revs]|artifacts|log|zip <file> [--submission]|files <paths>> [--sarif out.sarif] [--allowlist file] [--root dir] [--quiet]`

Exit codes: `0` clean · `1` findings · `2` usage, configuration, or scan error.
An error is never reported as clean.

## Output

The scanner prints a table of **rule · file:line:col (or `@0xOFFSET` for binaries) ·
masked preview · fingerprint**. It never prints a full secret. A preview shows at most
4 leading characters, and never more than a fifth of the secret, followed by the
length. `--sarif` writes SARIF 2.1.0 for GitHub code scanning.

## Rules

Regexes for secret values live in **one place**: `tools/hooks/claude/redact.mjs`
(`RULES`). The session-log redactor, this scanner, and the Claude write blocker all use
it. `.gitleaks.toml` mirrors those rules in RE2 syntax; keep the two in sync.

| Rule                                                                           | Detects                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pem-block` / `pem-private-key-header`                                         | PEM keys, certificates, and CSRs, including truncated private keys                                                                                                                  |
| `aws-access-key-id` / `aws-secret-access-key`                                  | AWS access key IDs and secret keys                                                                                                                                                  |
| `aws-account-id-arn` / `aws-account-id-assignment`                             | AWS account IDs. AWS's documented example IDs are ignored                                                                                                                           |
| `aws-iot-endpoint`                                                             | AWS IoT Core data endpoints                                                                                                                                                         |
| `jwt`                                                                          | JSON Web Tokens (for example, Cognito tokens)                                                                                                                                       |
| `llm-api-key` / `glm-api-key`                                                  | `sk-` style keys (OpenAI-compatible, Anthropic) and Zhipu GLM keys                                                                                                                  |
| `github-token` / `npm-token` / `google-api-key` / `slack-token` / `stripe-key` | Vendor tokens                                                                                                                                                                       |
| `url-credentials`                                                              | `scheme://user:<password>@host`                                                                                                                                                     |
| `kconfig-secret-default`                                                       | `default "<value>"` under a Kconfig `*_PASSWORD`/`*_PSK`/`*_TOKEN`... symbol                                                                                                        |
| `credential-assignment`                                                        | `password=`, `api_key:`, `client_secret`, `wifi_pass`, `psk`, and `CONFIG_*_PASSWORD=`                                                                                              |
| `vite-secret-env-name` _(scanner only)_                                        | `VITE_*SECRET/TOKEN/API_KEY...` names. Vite ships these values to every browser                                                                                                     |
| `high-entropy-string` _(scanner only)_                                         | A random-looking base64 or hex token on the same line as, and shortly after, a key-ish word (key, secret, token, auth, ...), quoted or unquoted (`token=<key>`, `.env` lines)       |
| `forbidden-file` _(scanner only)_                                              | `*.pem`, `*.key`, `*.crt`, `*.p12`, `.env*` (except `.env.example`), `sdkconfig`, `cdk.context.json`, IoT certificate names, `id_rsa`, and anything in `secrets/` except its README |
| `archive-build-output` _(submission zip only)_                                 | `node_modules/`, `dist/`, `build/`, `cdk.out/`, and firmware binaries                                                                                                               |

**False-positive filters.** These are deliberately narrow. The scanner skips:

- code references such as `process.env.X` or `z.string()`, and unquoted identifiers followed by `,`, `;`, or `)`
- placeholders: `<YOUR_KEY>`, `${VAR}`, `${{ secrets.X }}`, ALL_CAPS words, and `[REDACTED:…]` markers

There are **no inline ignore comments**.

## Allowlist (`allowlist.json`)

To suppress a false positive, add an entry that names the exact path, rule, and
fingerprint, plus a justification of at least 15 characters. Wildcards, directories,
unknown rules, and unknown fields are rejected, and the scan exits with code 2. Every
change to this file is a reviewed change.

```json
{
  "entries": [
    {
      "path": "docs/example.md",
      "rule": "jwt",
      "fingerprint": "<24-hex from the scanner output>",
      "justification": "Expired sample token from the Cognito docs, not valid anywhere."
    }
  ]
}
```

The fingerprint is a scrypt hash of the rule and the secret. That keeps it stable when
lines move, and a weak password cannot be brute-forced from a printed fingerprint.

## Enforcement points

1. **Claude Code:** the `PreToolUse` hook `tools/hooks/claude/block-secrets.mjs` runs on
   Write, Edit, MultiEdit, and NotebookEdit. It exits with code 2 and gives a masked
   reason. It fails closed if the scanner cannot load.
2. **git:** run `npm run hooks:install` once per clone.
   - `pre-commit` scans the staged index.
   - `commit-msg` enforces Conventional Commits and rejects secrets in commit messages.
   - `pre-push` scans the commits that are about to be pushed.
3. **CI (`.github/workflows/ci.yml`):**
   - Tree and history scans, plus gitleaks v8.30.0 (sha256-verified), with SARIF uploaded to code scanning
   - actionlint
   - `npm audit` and `npm audit signatures`
   - Lint, typecheck, and test
   - Semgrep `p/owasp-top-ten` and `p/secrets`
4. **Submission:** `npm run package:submission`.

**gitleaks is optional locally.** On Windows run `winget install gitleaks`, then
`gitleaks git --config .gitleaks.toml --redact`.

## If a real secret is found

Stop. **Rotate the credential first**, then remove it, using history rewriting if it
was committed. Rotation is required because the secret may already have been copied.
Then tell the team.

## Development

`npm test -w tools/secret-scan` runs the tests. The other checks are `npm run lint`,
`npm run typecheck`, and `npm run format:check`.

Tests generate every fake secret **at runtime** from random bytes, and literal prefixes
are split (for example `"AK" + "IA"`). No realistic secret literal exists in this
directory.
