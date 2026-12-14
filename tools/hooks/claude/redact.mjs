// SPDX-License-Identifier: UNLICENSED
/**
 * Secret detection rules + redaction, shared by local session-logging hooks,
 * the Claude write-blocker, and tools/secret-scan.
 *
 * Why: anything written to disk may end up committed. If anyone pastes a key,
 * certificate, or token into the chat, it must be scrubbed BEFORE it reaches
 * disk. This is one layer of defense in depth; gitleaks and tools/secret-scan
 * scan the log again before commit.
 *
 * This file is the SINGLE SOURCE of secret-value regexes. tools/secret-scan
 * imports RULES from here and layers entropy, filename, and policy checks on
 * top; .gitleaks.toml mirrors these rules in RE2 syntax (keep them in sync).
 *
 * Rule contract:
 *   - `re` must carry the `g` flag (redact() and the scanner iterate matches).
 *   - The whole match is the secret, EXCEPT where `secretGroup` names the
 *     capture group holding the secret (the rest is a readable key name).
 *     Rules that need context but no readable prefix use lookbehind so the
 *     match itself is only the secret value.
 *
 * Patterns are deliberately conservative to keep false negatives low.
 */

/** @typedef {{ id: string, description: string, re: RegExp, secretGroup?: number }} SecretRule */

/** @type {SecretRule[]} */
export const RULES = [
  // PEM blocks: private keys, certificates, CSRs. Matched as a whole block: a BEGIN line,
  // a plausible body (optional RFC 1421 headers such as `Proc-Type:`, then base64 with at
  // least one 16-char run), and the END line with the SAME label (backreference). Line
  // breaks may be real or escaped (`\n` inside a JS/JSON string, e.g. bundles and source
  // maps). The body can't contain `-`, so it never spans another armor line. Why: library
  // string tables (mbedTLS pk_internal.h in firmware images) hold BEGIN/END literals for
  // several labels back to back, with no body; those are not keys.
  {
    id: "pem-block",
    description: "PEM-encoded key, certificate, or CSR block",
    re: /-----BEGIN ([A-Z0-9]+(?: [A-Z0-9]+)*)-----(?:\s|\\[rn])+(?:[A-Za-z][A-Za-z-]*:[ \t][^\r\n\\]*(?:\s|\\[rn])+)*[A-Za-z0-9+/]{16}[A-Za-z0-9+/=\s\\]*?-----END \1-----/g,
  },
  // A private-key header followed by key material but no END line (truncated paste, split
  // string). The match covers the header and the base64 run after it, so redaction removes
  // the material; a bare header (no body) is library text, not a key.
  {
    id: "pem-private-key-header",
    description: "PEM private-key header with key material (possibly truncated)",
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[rn])+(?:[A-Za-z][A-Za-z-]*:[ \t][^\r\n\\]*(?:\s|\\[rn])+)*[A-Za-z0-9+/]{40}[A-Za-z0-9+/=\s\\]*/g,
  },
  // AWS access key IDs (long-term AKIA, temporary ASIA, etc.).
  {
    id: "aws-access-key-id",
    description: "AWS access key ID",
    re: /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|APKA)[A-Z0-9]{16}\b/g,
  },
  // AWS secret access key in assignment context.
  {
    id: "aws-secret-access-key",
    description: "AWS secret access key assignment",
    re: /(aws_?secret_?access_?key|secretAccessKey)(["'\s:=]+)([A-Za-z0-9/+=]{40})/gi,
    secretGroup: 3,
  },
  // AWS account ID inside an ARN (arn:partition:service:region:ACCOUNT:...).
  // The account ID identifies our AWS account; it must never be committed.
  {
    id: "aws-account-id-arn",
    description: "AWS account ID inside an ARN",
    re: /(?<=\barn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:)\d{12}(?=:)/g,
  },
  // AWS account ID assigned to an obviously named key (AWS_ACCOUNT_ID=..., accountId: ...).
  {
    id: "aws-account-id-assignment",
    description: "AWS account ID assignment",
    re: /(?<=\b(?:aws_?)?account_?id["']?\s*[:=]\s*["']?)\d{12}\b/gi,
  },
  // AWS IoT data endpoint (account-identifying; never publish).
  {
    id: "aws-iot-endpoint",
    description: "AWS IoT Core data endpoint",
    re: /\b[a-z0-9]{10,20}(?:-ats)?\.iot\.[a-z0-9-]+\.amazonaws\.com\b/gi,
  },
  // JSON Web Tokens (Cognito ID/access tokens etc.).
  {
    id: "jwt",
    description: "JSON Web Token",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  // OpenAI-compatible / Anthropic / generic "sk-" style LLM keys.
  {
    id: "llm-api-key",
    description: "LLM provider API key (sk- style)",
    re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  // Zhipu GLM style keys: 32 hex chars, a dot, 16 alphanumerics.
  {
    id: "glm-api-key",
    description: "Zhipu GLM style API key",
    re: /\b[0-9a-f]{32}\.[0-9A-Za-z]{16}\b/g,
  },
  // GitHub tokens.
  {
    id: "github-token",
    description: "GitHub token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g,
  },
  // npm automation / publish tokens.
  {
    id: "npm-token",
    description: "npm access token",
    re: /\bnpm_[A-Za-z0-9]{36}\b/g,
  },
  // Google API keys.
  {
    id: "google-api-key",
    description: "Google API key",
    // The key may end in "-", which is not a word character, so a trailing \b would miss
    // it; a negative lookahead ends the match at the 35th character instead.
    re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  },
  // Slack tokens.
  {
    id: "slack-token",
    description: "Slack token",
    re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  // Stripe live/test secret & restricted keys (future subscription billing).
  {
    id: "stripe-key",
    description: "Stripe secret or restricted key",
    re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  },
  // Credentials embedded in a URL: scheme://user:PASSWORD@host (mqtt, https, ...).
  {
    id: "url-credentials",
    description: "Password embedded in a URL",
    re: /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]{3,}(?=@)/gi,
  },
  // Kconfig symbol defaults that bake a secret into firmware builds:
  //   config WIFI_PASSWORD
  //       string "Wi-Fi password"
  //       default "<value>"      <- only the value is matched
  {
    id: "kconfig-secret-default",
    description: "Secret baked into a Kconfig default",
    re: /(?<=\bconfig[ \t]+[A-Z0-9_]*(?:PASSWORD|PASSWD|PSK|PASSPHRASE|SECRET|TOKEN|API_KEY|PRIVATE_KEY)[A-Z0-9_]*[ \t]*\r?\n(?:[ \t]+[^\n]*\n){0,15}?[ \t]+default[ \t]+")[^"\n]+(?=")/g,
  },
  // Generic credential assignment: password=..., api_key: "...", wifi_pass ...,
  // and sdkconfig/prj.conf lines such as CONFIG_ESP_WIFI_PASSWORD="...".
  // Keeps the key name so the log stays readable; redacts only the value.
  {
    id: "credential-assignment",
    description: "Credential assigned to a password/secret/token/key name",
    re: /\b((?:[A-Za-z0-9_]*(?:password|passwd|pwd|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|wifi[_-]?pass(?:word)?|psk))\b["']?\s*[:=]\s*)(["']?)([^\s"']{6,})\2/gi,
    secretGroup: 3,
  },
];

/**
 * Replace every secret-looking substring with [REDACTED:<rule-id>].
 * For rules with a `secretGroup`, only the secret portion is replaced so the
 * surrounding key name keeps the log readable.
 * @param {string} text
 * @returns {{ text: string, hits: string[] }}
 */
export function redact(text) {
  if (typeof text !== "string" || text.length === 0) return { text: text ?? "", hits: [] };
  const hits = [];
  let out = text;
  for (const { id, re } of RULES) {
    out = out.replace(re, (...args) => {
      hits.push(id);
      if (id === "credential-assignment") {
        // args: match, prefix, quote, value, ...
        return `${args[1]}${args[2]}[REDACTED:${id}]${args[2]}`;
      }
      if (id === "aws-secret-access-key") {
        // args: match, keyName, separator, value, ...
        return `${args[1]}${args[2]}[REDACTED:${id}]`;
      }
      return `[REDACTED:${id}]`;
    });
  }
  return { text: out, hits };
}
