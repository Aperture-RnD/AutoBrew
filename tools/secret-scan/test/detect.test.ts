// SPDX-License-Identifier: UNLICENSED
import { describe, expect, it } from "vitest";
import { redact, RULES } from "../../hooks/claude/redact.mjs";
import { detectInText, fingerprint, maskSecret, shannonEntropy } from "../src/detect.ts";
import { CONTENT_RULES } from "../src/rules.ts";
import { ALNUM, distinctToken, FAKES, HEX, rand } from "./helpers.ts";

/** Rules whose match is public text rather than a secret value. */
const NON_SECRET_MATCH = new Set(["pem-private-key-header", "vite-secret-env-name"]);

describe("content rules", () => {
  it("detects a Google API key that ends in '-' (not a word character)", () => {
    const key = "AI" + "za" + rand(ALNUM + "_-", 34) + "-";
    expect(detectInText(`maps ${key}`).some((f) => f.ruleId === "google-api-key")).toBe(true);
  });

  it("has a runtime fake generator for every content rule", () => {
    expect(Object.keys(FAKES).sort()).toEqual(CONTENT_RULES.map((r) => r.id).sort());
  });

  for (const rule of CONTENT_RULES) {
    it(`detects ${rule.id} and never prints the secret`, () => {
      const fake = FAKES[rule.id]?.();
      if (!fake) throw new Error(`no fake for ${rule.id}`);
      const found = detectInText(fake.text);
      const hit = found.find((f) => f.ruleId === rule.id);
      expect(hit, `expected ${rule.id} in ${JSON.stringify(found)}`).toBeDefined();
      // Masking: the serialized finding must not contain the secret. The PEM
      // header and VITE_* name rules match public text (armor line / variable
      // name), so for them only the rule hit is asserted.
      if (!NON_SECRET_MATCH.has(rule.id)) expect(JSON.stringify(found)).not.toContain(fake.secret);
      expect(hit?.fingerprint).toMatch(/^[0-9a-f]{24}$/);
    });
  }

  it("reports 1-based line and column", () => {
    const fake = FAKES["github-token"]?.();
    const found = detectInText(`line one\n\n  ${fake?.text ?? ""}`);
    expect(found[0]).toMatchObject({ ruleId: "github-token", line: 3, column: 9 });
  });

  it("keeps the readable key name for assignment rules", () => {
    const fake = FAKES["credential-assignment"]?.();
    const [f] = detectInText(fake?.text ?? "");
    expect(f?.preview).toMatch(/^db_password=/);
  });

  it("prefers the PEM block over the private-key header inside it (dedupe)", () => {
    const fake = FAKES["pem-block"]?.();
    const found = detectInText(fake?.text ?? "");
    expect(found.map((f) => f.ruleId)).toEqual(["pem-block"]);
    expect(found[0]?.preview).toContain("BEGIN");
  });
});

describe("false-positive filters", () => {
  it.each([
    ["env reference", "password = process.env.DB_PASSWORD"],
    ["zod type", "password: z.string().min(12),"],
    ["identifier argument", "login({ password: userInput, secret: token, });"],
    ["TS type", "password: string;"],
    ["placeholder", 'api_key: "<YOUR_API_KEY>"'],
    ["template", "password=${DB_PASSWORD}"],
    ["GitHub secret expression", "token: ${{ secrets.GITHUB_TOKEN }}"],
    ["all-caps doc placeholder", "mqtt://user:PASSWORD@host"],
    ["redaction marker", "password=[REDACTED:credential-assignment]"],
    ["minified assignment", "function e(e){this.secret=e,this.hash=new Be,this.reset()}"],
    ["minified object", "return{accessToken:l,idToken:u,clockDrift:d*1e3-new Date()}"],
    ["minified SDK call", "({AccessToken:r,DeviceName:await gr()})"],
    ["AWS documentation account id", "arn:aws:iam::123456789012:role/Example"],
    ["DynamoDB Local account id", "arn:aws:dynamodb:ddblocal:000000000000:table/AutoBrew"],
  ])("ignores %s", (_name, text) => {
    expect(detectInText(text)).toEqual([]);
  });
});

describe("entropy detection", () => {
  it("computes Shannon entropy", () => {
    expect(shannonEntropy("")).toBe(0);
    expect(shannonEntropy("aaaa")).toBe(0);
    expect(shannonEntropy("abcd")).toBeCloseTo(2);
  });

  it("flags a random base64-ish token next to a key-ish name", () => {
    const token = distinctToken(40);
    const found = detectInText(`const signingKey = "${token}";`);
    expect(found.map((f) => f.ruleId)).toContain("high-entropy-string");
    expect(JSON.stringify(found)).not.toContain(token);
  });

  it("flags a random hex token next to a key-ish name", () => {
    const token = rand(HEX, 64);
    expect(detectInText(`hmac_key ${token}`).map((f) => f.ruleId)).toContain("high-entropy-string");
  });

  it("flags an unquoted name=<random key> assignment (env files, query strings)", () => {
    for (let i = 0; i < 20; i++) {
      const token = distinctToken(40);
      for (const line of [
        `token=${token}`,
        `SIGNING_KEY=${token}`,
        `export SESSION_KEY=${token}`,
        `https://example.test/cb?state=1&token=${token}`,
        `auth.key=${token}==`,
      ]) {
        const found = detectInText(line);
        expect(
          found.map((f) => f.ruleId),
          line,
        ).toContain("high-entropy-string");
        expect(JSON.stringify(found)).not.toContain(token);
      }
    }
  });

  it("does not split padded base64 at its padding", () => {
    // Base64 blobs next to a key-ish word whose pieces are not secrets on their own:
    // a short padded run followed by an identifier, and two blobs joined by `==`.
    for (let i = 0; i < 20; i++) {
      const pad = `${rand(ALNUM, 6)}==${"a".repeat(24)}`;
      expect(detectInText(`signature ${pad}`)).toEqual([]);
      const head = `${rand(ALNUM, 10)}+/${rand(ALNUM, 9)}=`;
      expect(detectInText(`key ${head}${"b".repeat(30)}`)).toEqual([]);
    }
    // A plain name=value with a low-entropy or wordy value stays quiet.
    expect(detectInText("token=AAAAAAAAAAAAAAAAAAAAAAAA1")).toEqual([]);
    expect(detectInText("KEY_FILE=secrets/aws/gw-1/private.pem.key")).toEqual([]);
  });

  it("ignores the same token without a key-ish name", () => {
    expect(detectInText(`const commit = "${distinctToken(40)}";`)).toEqual([]);
  });

  it("ignores low-entropy and identifier-like tokens", () => {
    expect(detectInText('secret_name = "AAAAAAAAAAAAAAAAAAAAAAAA1"')).toEqual([]);
    expect(detectInText('tokenFile = "autobrew-secret-scan/v1/rules"')).toEqual([]);
    expect(detectInText("SECRET_NAME_FOR_THE_AUTOBREW_GATEWAY_CERT")).toEqual([]);
  });

  it("ignores a short file path next to a key-ish word", () => {
    // Seen in a session log: a doc path in a sentence that also mentions secrets.
    const line = "Do not read secrets/; read `firmware/gateway-esp32s3/README.md` (gateway)";
    expect(detectInText(line)).toEqual([]);
    expect(detectInText("private key handling lives in cloud/lambdas2/core/claim-code.ts")).toEqual(
      [],
    );
  });

  it("still flags a slash-containing random key that is not followed by a file extension", () => {
    // Base64 keys contain `/`; only a following `.ext` marks a path.
    for (let i = 0; i < 20; i++) {
      const token = `${distinctToken(20)}/${distinctToken(19)}`;
      for (const line of [
        `api_key = "${token}"`,
        `secret ${token}.`,
        `private key ${token} next`,
      ]) {
        // Caught by some rule (credential-assignment wins the overlap on `api_key = "..."`).
        const found = detectInText(line);
        expect(found.length).toBeGreaterThan(0);
        expect(JSON.stringify(found)).not.toContain(token);
      }
    }
  });
});

describe("masking and fingerprints", () => {
  it("shows at most 4 chars and never more than a fifth of the secret", () => {
    const s = rand(HEX, 40);
    const m = maskSecret(s);
    expect(m).toContain(s.slice(0, 4));
    expect(m).not.toContain(s.slice(0, 5));
    expect(maskSecret("abcdefg")).toBe("a**** (7 chars)");
    expect(maskSecret("abc")).toBe("**** (3 chars)");
  });

  it("fingerprints are stable, rule-scoped, and do not reveal the secret", () => {
    const s = rand(HEX, 30);
    expect(fingerprint("jwt", s)).toBe(fingerprint("jwt", s));
    expect(fingerprint("jwt", s)).not.toBe(fingerprint("llm-api-key", s));
    expect(fingerprint("jwt", s)).not.toContain(s.slice(0, 8));
  });
});

describe("shared redact.mjs stays compatible", () => {
  it("exports RULES (all global regexes) and redact()", () => {
    expect(RULES.length).toBeGreaterThan(10);
    for (const r of RULES) expect(r.re.flags).toContain("g");
  });

  it("redacts every shared rule and keeps assignment key names readable", () => {
    for (const r of RULES) {
      const fake = FAKES[r.id]?.();
      if (!fake) throw new Error(`no fake for ${r.id}`);
      const { text, hits } = redact(fake.text);
      expect(hits, r.id).toContain(r.id);
      expect(text, r.id).not.toContain(fake.secret);
    }
    const fake = FAKES["credential-assignment"]?.();
    expect(redact(fake?.text ?? "").text).toBe('db_password: "[REDACTED:credential-assignment]"');
  });
});
