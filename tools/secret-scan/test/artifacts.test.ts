// SPDX-License-Identifier: UNLICENSED
/**
 * Artifact scanning (web/dist, cloud/cdk.out): machine-generated names are not reported,
 * but real-looking secrets are. Every "secret" here is generated at runtime; every
 * "benign" sample is built from the SHAPE of what CDK / esbuild / Vite emit (random hex
 * or base62 where those tools put hashes), never copied from a real artifact. Key names
 * are assembled with `j(...)` so this source file itself passes the (source-mode) scanner.
 */
import { randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import { detectInText } from "../src/detect.ts";
import { scanBytes } from "../src/findings.ts";
import { ALNUM, DIGITS, FAKES, HEX, LOWER, UPPER, distinctToken, rand } from "./helpers.ts";

const art = (path: string, text: string) =>
  scanBytes({ path, source: "artifact" }, Buffer.from(text, "utf8"));
const j = (...parts: string[]) => parts.join("");
const HEXUP = "0123456789ABCDEF";
const ACCESS = j("access", "Token");
const PASS = j("pass", "word");
const SECRET = j("sec", "ret");

/** A CDK logical ID: construct path words + 8 upper-case hex hash (x2 for exports). */
const logicalId = (words: string, hashes: 1 | 2) => `${words}${rand(HEXUP, 8 * hashes)}`;

describe("artifact context: machine-generated names are not secrets", () => {
  it("CDK asset hashes (asset zip names, asset.<hash> paths, *.json keys)", () => {
    const h = rand(HEX, 64);
    const assets = JSON.stringify(
      { files: { [h]: { destinations: { d: { objectKey: `${h}.zip`, assumeRoleArn: "x" } } } } },
      null,
      1,
    );
    const template = `{"Code":{"S3Bucket":"b","S3Key":"${h}.zip"},"Metadata":{"aws:asset:path":"asset.${h}"}}`;
    expect(art("cloud/cdk.out/AutoBrewApi.assets.json", assets)).toEqual([]);
    expect(art("cloud/cdk.out/AutoBrewApi.template.json", template)).toEqual([]);
  });

  it("CloudFormation logical IDs and export names", () => {
    const text = [
      `"USER_POOL_CLIENT_ID": {"Fn::ImportValue": "AutoBrewAuth:${logicalId("ExportsOutputRefUsersSpa", 2)}"}`,
      `"Authorizer": {"name": "${logicalId("AutoBrewApiAuthorizer", 1)}", "token": "x"}`,
    ].join("\n");
    expect(art("cloud/cdk.out/AutoBrewApi.template.json", text)).toEqual([]);
  });

  it("token-lifetime units and minified member reads", () => {
    const tpl = `"TokenValidityUnits": {"${j("Access", "Token")}": "${j("min", "utes")}"}`;
    const js = j(
      `n.${PASS}=r.url.${PASS}||void 0;`,
      `g={${ACCESS}:vt.token,expiresAt:1};`,
      `new C({clientId:e.clientId,client${j("Sec", "ret")}:e.client${j("Sec", "ret")},x:1})`,
    );
    expect(art("cloud/cdk.out/AutoBrewAuth.template.json", tpl)).toEqual([]);
    expect(art("cloud/cdk.out/asset.x/index.js", js)).toEqual([]);
  });

  it("library identifiers and Vite chunk names in minified bundles", () => {
    const js = [
      `const k="X-Amz-S3session-${j("To", "ken")}",o={${j("resolveAwsSdk", "SigV4AConfig")}:()=>Hd};`,
      `const s={${j("To", "ken")}EnvKey:()=>wy,${j("resolveAWSSDK", "SigV4Config")}:()=>Dle};`,
      `const t=["EC2ThrottledException","CreateOAuth2${j("To", "ken")}Request","Sha256WebCrypto"];`,
      `let{createCognitoAuth:e}=await import("./cognitoAuth-${rand(ALNUM, 8)}.js");`,
    ].join("\n");
    expect(art("web/dist/assets/index-abc.js", js)).toEqual([]);
  });

  it("source maps: escaped sources are scanned as real text; node_modules sources skipped", () => {
    const own = `export class S {\n  constructor(${SECRET}) {\n    this.${SECRET} = ${SECRET};\n  }\n}\n`;
    const map = JSON.stringify({
      version: 3,
      sources: ["../../src/own.ts", "../../node_modules/lib/index.js"],
      sourcesContent: [own, `const apiKey = "${distinctToken(40)}";`],
      names: [],
      mappings: "AAAA",
    });
    expect(art("cloud/cdk.out/asset.x/index.js.map", map)).toEqual([]);
  });

  it("the relaxations apply to artifacts only (source scanning is unchanged)", () => {
    // The 16 hex digits of the export suffix are all DISTINCT (a random permutation), so the
    // token's entropy is fixed and above the source threshold on every run (a plain random
    // suffix occasionally repeats digits and drops below it: a flaky test, not a scanner gap).
    const suffix = Array.from({ length: HEXUP.length }, (_, i) => HEXUP.charAt(i))
      .map((c) => ({ c, k: randomInt(1 << 30) }))
      .sort((a, b) => a.k - b.k)
      .map((x) => x.c)
      .join("");
    const line = `const token = "ExportsOutputRefUsersSpa${suffix}";`;
    expect(detectInText(line, { context: "artifact" })).toEqual([]);
    expect(detectInText(line).map((f) => f.ruleId)).toEqual(["high-entropy-string"]);
  });
});

describe("artifact context: real-looking secrets are still caught", () => {
  /** A random base64 secret access key, shaped like the ones AWS issues (generated now). */
  const awsLikeSecret = () => rand(UPPER + LOWER + DIGITS + "+/", 40);

  it("a fake key inside a cdk.out template, assets file and tree.json", () => {
    const cases = [
      ["cloud/cdk.out/AutoBrewApi.template.json", `"Variables":{"API_KEY":"${distinctToken(40)}"}`],
      ["cloud/cdk.out/AutoBrewApi.assets.json", `{"${SECRET}AccessKey": "${awsLikeSecret()}"}`],
      [
        "cloud/cdk.out/tree.json",
        `{"attributes":{"client${j("Sec", "ret")}":"${rand(LOWER + DIGITS, 40)}"}}`,
      ],
    ] as const;
    for (const [path, text] of cases) expect(art(path, text).length, path).toBeGreaterThan(0);
  });

  it("every structured-token fake is caught inside a CDK asset bundle", () => {
    for (const [id, make] of Object.entries(FAKES)) {
      const f = make();
      // Raw, on its own line between minified code (line-anchored rules need real lines).
      const found = art(
        "cloud/cdk.out/asset.x/index.js",
        `var a=1;
${f.text}
var b=2;`,
      );
      expect(found.length, id).toBeGreaterThan(0);
    }
  });

  it("random tokens are never mistaken for machine-generated names (per alphabet/length)", () => {
    // Every token the SOURCE scanner reports must also be reported in an artifact. One
    // token per line so each line has its own key-ish context; one detect call per batch.
    // Kept small because every finding gets a scrypt fingerprint; the large-sample rates
    // are measured directly on isWordy (see its doc comment in detect.ts).
    // Seeded (not crypto) randomness: the residual rate measured for isWordy (about 1 in
    // 140 000 random 20-char tokens, none at ≥ 32, see detect.ts) must not make this flaky.
    // A different fixed sample is drawn whenever the seed below is changed.
    let state = 0x5eed2d02;
    const next = () => {
      // mulberry32
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const seeded = (alphabet: string, n: number) =>
      Array.from({ length: n }, () => alphabet.charAt(Math.floor(next() * alphabet.length))).join(
        "",
      );
    const alphabets = {
      alnum: ALNUM,
      base64: ALNUM + "+/",
      lowerDigits: LOWER + DIGITS,
    };
    for (const [name, alphabet] of Object.entries(alphabets)) {
      for (const n of [20, 32]) {
        const lines = Array.from({ length: 30 }, () => `"Token": "${seeded(alphabet, n)}"`);
        lines.push(...Array.from({ length: 10 }, () => `"Token": "${distinctToken(n)}"`));
        const text = lines.join("\n");
        const source = detectInText(text).length;
        expect(source, `${name}/${String(n)} source`).toBeGreaterThan(25);
        expect(detectInText(text, { context: "artifact" }).length, `${name}/${String(n)}`).toBe(
          source,
        );
      }
    }
  }, 120_000);

  it("a fake key next to a CDK-shaped name or a .zip-like neighbour is still caught", () => {
    const text = [
      `"PrivateKeyHex": "${rand(HEX, 64)}"`,
      `"Token": "${distinctToken(32)}", "Next": "a.zip"`,
      `"Signing${j("Sec", "ret")}": "${rand(UPPER + DIGITS, 24)}${rand(HEXUP, 8)}"`,
    ].join("\n");
    expect(art("cloud/cdk.out/AutoBrewWeb.template.json", text).length).toBe(3);
  });

  it("a fake key in OUR source inside a source map is caught (reported per source)", () => {
    const map = JSON.stringify({
      version: 3,
      sources: ["../../lambdas/core/x.ts"],
      sourcesContent: [`export const apiKey = "${distinctToken(40)}";\n`],
      mappings: "AAAA",
    });
    const found = art("cloud/cdk.out/asset.x/index.js.map", map);
    expect(found.map((f) => f.path)).toEqual([
      "cloud/cdk.out/asset.x/index.js.map!/lambdas/core/x.ts",
    ]);
    expect(found[0]?.line).toBe(1);
  });

  it("a malformed source map is scanned as plain text (never skipped)", () => {
    const found = art(
      "cloud/cdk.out/asset.x/index.js.map",
      `{"broken": "apiKey=${distinctToken(40)}"`,
    );
    expect(found.length).toBeGreaterThan(0);
  });
});
