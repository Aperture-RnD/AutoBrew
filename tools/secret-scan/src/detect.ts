// SPDX-License-Identifier: UNLICENSED
/**
 * Core detection: run every content rule plus entropy detection over a text
 * and return findings that carry a MASKED preview and a one-way fingerprint.
 * The raw secret never leaves this module.
 */
import { scryptSync } from "node:crypto";
import { CONTENT_RULES, ENTROPY_RULE_ID, type ContentRule } from "./rules.ts";

/** A detection inside one text, before it is attached to a file/commit. */
export interface TextFinding {
  readonly ruleId: string;
  /** 1-based line of the start of the secret. */
  readonly line: number;
  /** 1-based column of the start of the secret. */
  readonly column: number;
  /** Masked, safe-to-print preview. Never the full secret. */
  readonly preview: string;
  /** Stable one-way fingerprint of rule + secret, used by the allowlist. */
  readonly fingerprint: string;
}

/** Internal candidate with offsets; holds the secret only transiently. */
interface Candidate {
  ruleId: string;
  start: number;
  end: number;
  secret: string;
  label: string;
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Mask a secret for display: at most 4 leading characters and never more than
 * a fifth of the secret, followed by its length. PEM blocks show only the
 * (non-secret) BEGIN header.
 */
export function maskSecret(secret: string): string {
  const pem = /^-----BEGIN [A-Z0-9 ]+-----/.exec(secret);
  if (pem) return `${pem[0]}… (${secret.length} chars)`;
  const shown = Math.min(4, Math.floor(secret.length / 5));
  return `${secret.slice(0, shown)}${"*".repeat(4)} (${secret.length} chars)`;
}

/**
 * One-way fingerprint of a finding. scrypt (not a bare hash) so that a short,
 * low-entropy password cannot be recovered from a printed fingerprint by a
 * quick dictionary attack; the rule ID acts as a domain-separating salt.
 */
export function fingerprint(ruleId: string, secret: string): string {
  return scryptSync(secret, `autobrew-secret-scan/v1/${ruleId}`, 12, {
    N: 1 << 14,
    r: 8,
    p: 1,
  }).toString("hex");
}

/**
 * Placeholders and redaction markers that are not secrets. Applied to every
 * rule so docs can say `password=<your-password>` or `${{ secrets.X }}`.
 */
function isPlaceholder(secret: string): boolean {
  if (/REDACTED/i.test(secret)) return true;
  if (/^(.)\1+$/.test(secret)) return true; // xxxxxx, ******, 000000
  if (/\$\{|\{\{|^<.*>$|^%[A-Z_]+%$/.test(secret)) return true; // ${VAR} {{ x }} <placeholder> %VAR%
  return false;
}

/**
 * Placeholder WORDS used in docs for free-form values (password=YOUR_PASSWORD,
 * mqtt://user:PASSWORD@host). Only applied to free-form rules: for structured
 * rules (AKIA..., ghp_...) an all-caps random value is still a real key.
 */
function isPlaceholderWord(secret: string): boolean {
  if (/^[A-Z][A-Z_]*$/.test(secret)) return true; // ALL_CAPS: PASSWORD, YOUR_TOKEN
  return /^(?:your|example|sample|dummy|placeholder|changeme)(?:[-_]|$)/i.test(secret);
}

/** Rules whose secret is a free-form value rather than a structured token. */
const FREE_FORM_RULES = new Set([
  "credential-assignment",
  "url-credentials",
  "kconfig-secret-default",
]);

/**
 * Random-looking but structured identifiers: lowercase words joined by
 * - _ / . (e.g. "autobrew-secret-scan/v1/"). Real keys are not shaped like this.
 */
function isWordyIdentifier(token: string): boolean {
  return /^[a-z0-9]+(?:[-_/.][a-z0-9]+)+[-_/.]?$/.test(token) && /[a-z]{4,}/.test(token);
}

/** AWS's documented example account IDs and the local-emulator ID. */
const EXAMPLE_ACCOUNT_IDS = new Set(["123456789012", "111122223333", "000000000000"]);

/**
 * Values on the right of `password =` that are code, not literals:
 * `process.env.X`, `z.string()`, `opts.password`, TS types, etc.
 * Why: the shared credential-assignment rule is tuned for log redaction where
 * over-matching is harmless; in source scanning these would be noise.
 */
function isCodeExpression(value: string, quoted: boolean): boolean {
  // `secret: token,` / `password = pw;` - an unquoted identifier followed by a
  // statement/argument separator is a variable reference, not a literal.
  if (!quoted && /^[A-Za-z_$][\w$]*[,;)]+$/.test(value)) return true;
  // Minified bundles (web/dist): `this.secret=e,this.hash=...`, `{accessToken:l,idToken:u}`.
  // A 1-3 char identifier, a comma, then another property/assignment is code, not a
  // literal. Kept this narrow so an unquoted literal containing a comma still matches.
  if (!quoted && /^[A-Za-z_$][\w$]{0,2},[A-Za-z_$][\w$]*[.:=]/.test(value)) return true;
  // Minified member reads (AWS SDK bundles in cdk.out): a dotted identifier followed by a
  // logical operator or a separator, e.g. a URL's password member OR-ed with a default, or
  // a property copied from another object. Code, not a literal. Unquoted values only.
  if (!quoted && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+(?:\|\||\?\?|&&|[,;)}\]])/.test(value))
    return true;
  const v = value.replace(/[,;]+$/, "");
  if (/[()[\]{}<>$`]|\?\./.test(v)) return true;
  if (
    /^(?:process|import\.meta|env|secrets|config|cfg|opts|options|props|this|self|args|ctx|input|req|params)\./.test(
      v,
    )
  )
    return true;
  if (/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/.test(v)) return true; // dotted identifier
  if (
    /^(?:string|number|boolean|undefined|null|true|false|required|optional|none|unknown|never|any)$/i.test(
      v,
    )
  )
    return true;
  return false;
}

/** Decide whether a regex candidate is a real-looking secret. */
function keepCandidate(rule: ContentRule, secret: string, quoted: boolean): boolean {
  // Policy rules flag names (e.g. VITE_*_SECRET), which are ALL_CAPS by design.
  if (rule.id !== "vite-secret-env-name" && isPlaceholder(secret)) return false;
  if (FREE_FORM_RULES.has(rule.id) && isPlaceholderWord(secret)) return false;
  if (
    (rule.id === "aws-account-id-arn" || rule.id === "aws-account-id-assignment") &&
    EXAMPLE_ACCOUNT_IDS.has(secret)
  ) {
    return false;
  }
  if (rule.id === "credential-assignment" && isCodeExpression(secret, quoted)) return false;
  // Token-lifetime settings (Cognito TokenValidityUnits) map a token NAME to a time UNIT.
  if (rule.id === "credential-assignment" && UNIT_WORDS.test(secret)) return false;
  return true;
}

/** Time units used as values of token-lifetime settings. */
const UNIT_WORDS = /^(?:milliseconds|seconds|minutes|hours|days|weeks|months|years)$/i;

/**
 * Artifact-only (minified bundles, CDK cloud assembly) shapes that are machine-generated
 * names, never credentials. Applied ONLY when scanning built artifacts, so source-tree
 * scanning is unchanged; real secrets in artifacts are random strings that none of these
 * match (see the tests with runtime-generated fake keys inside cdk.out-style files).
 */
function isArtifactName(token: string, before: string, after: string): boolean {
  // A file name: a CDK asset zip named by its hash, an `asset.<hash>` directory, a Vite
  // chunk (`<name>-<8 chars>.js`).
  if (/^\.(?:zip|js|mjs|cjs|css|map|json|html|svg|png|woff2?|txt)\b/.test(after)) return true;
  if (/(?:^|[/\\"'\s])asset\.$/.test(before)) return true;
  // CloudFormation logical IDs / export names CDK derives from the construct path plus an
  // 8-hex hash suffix (two for cross-stack exports). The rest must be made of words.
  const logical = /^([A-Z][A-Za-z0-9]*?)((?:[0-9A-F]{8}){1,2})$/.exec(token);
  if (logical?.[1] !== undefined && logical[1].length >= 6 && isWordy(logical[1])) return true;
  // Library identifiers in minified code (camel-case words with version digits).
  return isWordy(token);
}

/** The ~190 most frequent English letter pairs (lower case), for {@link isWordy}. */
const COMMON_BIGRAMS = new Set(
  (
    "th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io le " +
    "ve co me de hi ri ro ic ne ea ra ce li ch ll be ma si om ur ca el ta la ns di fo ho pe ec " +
    "pr no ct us ac ot il tr ly nc et ut ss so rs un lo wa ge ie wh ee wi em ad ol rt po we na " +
    "ul ni ts mo ow pa im mi ai sh ir su id os iv ia am fi ci vi pl ig tu ev ld ry mp fe bl ab " +
    "gh ty op wo sa ay ex ke fr oo av ag if ap gr od bo sp rd do uc bu ei ov by rm ep tt oc fa " +
    "ef cu rn sc gi da yo cr cl du ga qu ue ff ba ey ls va um pp ua up lu go ht ru ug ds lt pi " +
    "rc rr eg au ck ew mu br bi pt ak"
  ).split(" "),
);

/**
 * True when the token parses COMPLETELY as a camel-case identifier made of real-looking
 * words, like the AWS SDK names in minified bundles ("CreateOAuth2TokenRequest",
 * "resolveAWSSDKSigV4Config", "EC2ThrottledException"). Split on digits and `-`/`_`, every
 * letter chunk must decompose into words that are a capital + ≥ 2 lower-case letters, all
 * capitals (acronyms), or ≥ 3 lower-case letters; every word contains a vowel (one
 * 3-letter capitalized exception, "Sdk"); there are fewer acronym runs than words; and at least two
 * "long" words (≥ 4 letters with ≥ 2 of a/e/i/o/u) cover at least half of the letters; and
 * at least one word is capitalized (camel case: random lower-case + digit text never is);
 * and ≥ 60 % of the letter pairs inside the token and inside every word of ≥ 4 letters are
 * common English pairs. Measured on 3 million random alphanumeric tokens per length, about
 * 1 in 140 000 of length 20, 1 in 400 000 of length 24 and none of length ≥ 32 pass, so
 * artifact scanning stays effectively as sensitive as source scanning for real keys.
 */
function isWordy(token: string): boolean {
  const letters = token.replace(/[^A-Za-z]/g, "");
  if (letters.length < 8) return false;
  if (letters.replace(/[^a-z]/g, "").length / letters.length < 0.4) return false;
  let lowerWords = 0;
  let acronymRuns = 0;
  let vowelless = 0;
  let longWords = 0;
  let longLetters = 0;
  let capWords = 0;
  let bigrams = 0;
  let commonBigrams = 0;
  for (const chunk of token.split(/[0-9_-]+/)) {
    if (chunk === "") continue;
    const words = chunk.match(/[A-Z][a-z]+|[A-Z]+(?![a-z])|[a-z]+/g) ?? [];
    if (words.join("") !== chunk) return false;
    for (const w of words) {
      if (!/[a-z]/.test(w)) {
        acronymRuns++;
        continue;
      }
      // Random text is full of two-letter capital+lower pairs ("Xq") and short runs.
      if (w.length < 3) return false;
      // A lower-case run must contain a vowel; one 3-letter capitalized word may not ("Sdk").
      if (!/[aeiouy]/i.test(w) && (/^[a-z]/.test(w) || w.length > 3 || ++vowelless > 1))
        return false;
      lowerWords++;
      if (/^[A-Z]/.test(w)) capWords++;
      const lw = w.toLowerCase();
      let common = 0;
      for (let i = 0; i + 1 < lw.length; i++) {
        if (COMMON_BIGRAMS.has(lw.slice(i, i + 2))) common++;
      }
      // Every word of ≥ 4 letters must itself be pronounceable ("Config", "Throttled").
      if (lw.length >= 4 && common < (lw.length - 1) * 0.6) return false;
      bigrams += lw.length - 1;
      commonBigrams += common;
      if (w.length >= 4 && (w.match(/[aeiou]/gi) ?? []).length >= 2) {
        longWords++;
        longLetters += w.length;
      }
    }
  }
  // Identifiers are dominated by a few long, pronounceable words with few acronyms;
  // random text scatters lone capitals and short consonant-heavy runs everywhere.
  return (
    capWords > 0 &&
    acronymRuns < lowerWords &&
    longWords >= 2 &&
    longLetters * 2 >= letters.length &&
    // Pronounceable: real words are mostly common English letter pairs (SDK names score
    // ≥ 0.63); random text scores around 0.28 (the share of all pairs in the set).
    bigrams >= 10 &&
    commonBigrams >= bigrams * 0.6
  );
}

/** Run the regex content rules. */
function regexCandidates(text: string, rules: readonly ContentRule[]): Candidate[] {
  const out: Candidate[] = [];
  for (const rule of rules) {
    // Clone with g (iterate) + d (capture-group offsets) so callers never share lastIndex state.
    const flags = [...new Set(`${rule.re.flags}gd`)].join("");
    const re = new RegExp(rule.re.source, flags);
    for (const m of text.matchAll(re)) {
      const whole = m[0];
      const group = rule.secretGroup ?? 0;
      const groupText = m[group];
      const span = m.indices?.[group];
      if (!groupText || !span) continue;
      const start = span[0];
      const rel = start - m.index;
      // A literal is quoted when the character right before it is a quote.
      const quoted = start > 0 && /["']/.test(text[start - 1] ?? "");
      if (!keepCandidate(rule, groupText, quoted)) continue;
      // Readable key name (e.g. "db_password") shown before the masked value.
      const label = rel > 0 ? whole.slice(0, rel).replace(/["'\s:=]+$/, "") : "";
      out.push({ ruleId: rule.id, start, end: start + groupText.length, secret: groupText, label });
    }
  }
  return out;
}

/** Key-ish words that make a nearby random token suspicious. */
const KEYISH = /(?:key|secret|token|passw|pwd|credential|auth|private|signature|salt|psk|bearer)/i;
/**
 * Random-looking token candidates (base64/base64url/hex).
 *
 * A token starts either after a non-token character, or right after an unquoted
 * assignment `name=` (`token=<key>`, `.env` lines such as `SIGNING_KEY=<key>`, URL query
 * parameters). Why the second case is narrow: `=` is also base64 padding, so a token may
 * only start after `=` when what comes before the `=` is a short identifier-like name
 * (letters, digits, `_`, `.`, `-`; no `+`, `/` or `=`) that itself starts after a
 * separator. After `==` padding nothing qualifies, and base64 with `+` or `/` in it is not
 * a name. A single-padded blob directly followed by more token characters could still look
 * like `name=`, but it is reported only if a key-ish word precedes it and the second part
 * is random, which is what we want for a secret anyway.
 */
const TOKEN =
  /(?:(?<![A-Za-z0-9+/_=-])|(?<=(?:^|[^A-Za-z0-9+/_=.-])[A-Za-z_][A-Za-z0-9_.-]{0,63}=))[A-Za-z0-9+/_-]{20,}={0,2}(?![A-Za-z0-9+/_=-])/g;

/**
 * Entropy threshold for a token: a fraction of the maximum possible entropy
 * for its length/alphabet. Calibrated on random tokens: random base64 of
 * length 20/40/64 averages 4.0/4.7/5.1 bits; identifiers sit well below.
 */
function entropyThreshold(token: string): number | undefined {
  if (/^[0-9a-fA-F]+$/.test(token)) return token.length >= 32 ? 3.0 : undefined;
  return 0.82 * Math.log2(Math.min(token.length, 64));
}

/** Entropy-based candidates: random-looking tokens on a line with a key-ish name before them. */
function entropyCandidates(text: string, artifact: boolean): Candidate[] {
  const out: Candidate[] = [];
  let lineStart = 0;
  for (const line of text.split("\n")) {
    for (const m of line.matchAll(TOKEN)) {
      const token = m[0].replace(/=+$/, "");
      const idx = m.index;
      if (!KEYISH.test(line.slice(Math.max(0, idx - 60), idx))) continue;
      // Real keys mix letters and digits; long identifiers/paths rarely do.
      if (!/[0-9]/.test(token) || !/[A-Za-z]/.test(token)) continue;
      if ((token.match(/\//g) ?? []).length > 2) continue; // file paths / URLs
      // A short path ending in a file name, e.g. `firmware/gateway-esp32s3/README.md`: the
      // token stops at the `.`, so check what follows. Base64 secrets never continue with
      // `.ext` (`.` is outside their alphabet), so a real key is still caught.
      if (
        token.includes("/") &&
        /^\.[A-Za-z][A-Za-z0-9]{0,4}(?![A-Za-z0-9+/_-])/.test(line.slice(idx + m[0].length))
      )
        continue;
      if (isPlaceholder(token) || isWordyIdentifier(token)) continue;
      if (
        artifact &&
        isArtifactName(token, line.slice(Math.max(0, idx - 8), idx), line.slice(idx + m[0].length))
      )
        continue;
      const threshold = entropyThreshold(token);
      if (threshold === undefined || shannonEntropy(token) < threshold) continue;
      out.push({
        ruleId: ENTROPY_RULE_ID,
        start: lineStart + idx,
        end: lineStart + idx + token.length,
        secret: token,
        label: "",
      });
    }
    lineStart += line.length + 1;
  }
  return out;
}

/**
 * Drop overlapping candidates, keeping the longest span (e.g. a PEM block wins
 * over the private-key header inside it; a regex hit wins over entropy).
 */
function dedupe(cands: Candidate[]): Candidate[] {
  const sorted = [...cands].sort(
    (a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start,
  );
  const kept: Candidate[] = [];
  for (const c of sorted) {
    if (kept.some((k) => c.start < k.end && k.start < c.end)) continue;
    kept.push(c);
  }
  return kept.sort((a, b) => a.start - b.start);
}

/** Options for {@link detectInText}. */
export interface DetectOptions {
  /** Include entropy detection (default true). */
  readonly entropy?: boolean;
  /** Override the rule list (tests). */
  readonly rules?: readonly ContentRule[];
  /**
   * `artifact`: built output (minified bundles, CDK cloud assembly); also ignores the
   * machine-generated names described at {@link isArtifactName}. Default `source`.
   */
  readonly context?: "source" | "artifact";
}

/**
 * Scan a text and return masked findings with 1-based line/column positions.
 */
export function detectInText(text: string, opts: DetectOptions = {}): TextFinding[] {
  const rules = opts.rules ?? CONTENT_RULES;
  const cands = regexCandidates(text, rules);
  if (opts.entropy !== false) cands.push(...entropyCandidates(text, opts.context === "artifact"));
  const kept = dedupe(cands);
  if (kept.length === 0) return [];
  // Precompute line starts for offset -> line/column mapping.
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  return kept.map((c) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((lineStarts[mid] ?? 0) <= c.start) lo = mid;
      else hi = mid - 1;
    }
    const masked = maskSecret(c.secret);
    return {
      ruleId: c.ruleId,
      line: lo + 1,
      column: c.start - (lineStarts[lo] ?? 0) + 1,
      preview: c.label ? `${c.label}=${masked}` : masked,
      fingerprint: fingerprint(c.ruleId, c.secret),
    };
  });
}
