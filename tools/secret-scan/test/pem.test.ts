// SPDX-License-Identifier: UNLICENSED
/**
 * PEM rules: armor-line string tables (mbedTLS pk_internal.h inside firmware images) are
 * not keys, while real keys are caught in text, binaries, bundles and source maps. Every
 * key here is generated with node:crypto at test time; armor lines are assembled with
 * `pemLine` so no PEM literal appears in this file.
 */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redact } from "../../hooks/claude/redact.mjs";
import { detectInText } from "../src/detect.ts";
import { scanBytes } from "../src/findings.ts";
import { ALNUM, pemLine, rand } from "./helpers.ts";

const PRIV = ["PRIV", "ATE KEY"].join("");
const PEM_RULES = new Set(["pem-block", "pem-private-key-header"]);
const pemHits = (found: readonly { ruleId: string }[]) =>
  found.filter((f) => PEM_RULES.has(f.ruleId)).map((f) => f.ruleId);

/** A fresh private key in PEM (PKCS#8 or the legacy per-algorithm encoding). */
function freshKey(kind: "ec" | "rsa", format: "pkcs8" | "sec1" | "pkcs1"): string {
  const { privateKey } =
    kind === "ec"
      ? generateKeyPairSync("ec", { namedCurve: "P-256" })
      : generateKeyPairSync("rsa", { modulusLength: 2048 });
  return privateKey.export({ type: format, format: "pem" }).toString();
}

/** The mbedTLS-style table: BEGIN/END literals of DIFFERENT labels back to back, no body. */
function headerTable(sep: string): string {
  return [
    pemLine("BEGIN", `RSA ${PRIV}`),
    pemLine("END", `EC ${PRIV}`),
    pemLine("BEGIN", `EC ${PRIV}`),
    pemLine("END", `RSA ${PRIV}`),
    pemLine("BEGIN", "PUBLIC KEY"),
    pemLine("END", "PUBLIC KEY"),
    pemLine("BEGIN", PRIV),
    pemLine("END", PRIV),
    pemLine("BEGIN", `ENCRYPTED ${PRIV}`),
    pemLine("END", `ENCRYPTED ${PRIV}`),
  ].join(sep);
}

/** Bytes that look like a firmware image: binary noise around NUL-terminated strings. */
function firmwareLike(...strings: string[]): Buffer {
  const noise = () => Buffer.from([0x00, 0x8f, 0x01, 0xff, 0x00, 0x13, 0xe0, 0x00]);
  return Buffer.concat(strings.flatMap((s) => [noise(), Buffer.from(s, "latin1"), noise()]));
}

describe("pem rules: armor-line tables are not keys", () => {
  it("a header/footer literal table does not match (text, NUL-separated, escaped)", () => {
    for (const sep of ["\n", "\0", "\\n", ""]) {
      expect(pemHits(detectInText(headerTable(sep))), JSON.stringify(sep)).toEqual([]);
    }
  });

  it("the same table inside a firmware-like binary is not reported", () => {
    const strs = headerTable("\n").split("\n");
    const found = scanBytes(
      { path: "firmware/gateway/build/app.bin", source: "artifact" },
      firmwareLike(...strs),
    );
    expect(pemHits(found)).toEqual([]);
  });

  it("BEGIN and END with different labels around a body don't form a block", () => {
    const text = `${pemLine("BEGIN", `RSA ${PRIV}`)}\n${rand(ALNUM, 20)}\n${pemLine("END", `EC ${PRIV}`)}`;
    // Not a pem-block (labels differ); the body is too short for the header rule.
    expect(pemHits(detectInText(text))).toEqual([]);
  });
});

describe("pem rules: real keys are still caught", () => {
  const keys = [
    ["EC PKCS#8", freshKey("ec", "pkcs8")],
    ["EC SEC1", freshKey("ec", "sec1")],
    ["RSA PKCS#1", freshKey("rsa", "pkcs1")],
  ] as const;

  it("in plain text, and redacted completely", () => {
    for (const [name, pem] of keys) {
      expect(pemHits(detectInText(`key:\n${pem}`)), name).toEqual(["pem-block"]);
      const body = pem.split("\n")[1] ?? "";
      expect(redact(pem), name).not.toContain(body);
    }
  });

  it("inside a firmware-like binary (next to the header table)", () => {
    for (const [name, pem] of keys) {
      const found = scanBytes(
        { path: "firmware/gateway/build/app.elf", source: "artifact" },
        firmwareLike(...headerTable("\n").split("\n"), pem),
      );
      expect(pemHits(found), name).toContain("pem-block");
    }
  });

  it("as an escaped string in a bundled .js file and in a .map file", () => {
    for (const [name, pem] of keys) {
      const js = `var a=1;const k=${JSON.stringify(pem)};var b=2;`;
      const inJs = scanBytes(
        { path: "cloud/cdk.out/asset.x/index.js", source: "artifact" },
        Buffer.from(js),
      );
      expect(pemHits(inJs), name).toContain("pem-block");
      const map = JSON.stringify({
        version: 3,
        sources: ["../../lambdas/core/k.ts"],
        sourcesContent: [`export const k = ${JSON.stringify(pem)};\n`],
        mappings: "AAAA",
      });
      const inMap = scanBytes(
        { path: "cloud/cdk.out/asset.x/index.js.map", source: "artifact" },
        Buffer.from(map),
      );
      expect(pemHits(inMap), name).toContain("pem-block");
    }
  });

  it("a lone BEGIN header followed by key material without END (truncated) is flagged", () => {
    for (const [name, pem] of keys) {
      const lines = pem.trim().split("\n");
      const truncated = lines.slice(0, 3).join("\n"); // header + 2 body lines, no END
      expect(pemHits(detectInText(truncated)), name).toEqual(["pem-private-key-header"]);
      expect(redact(truncated), name).not.toContain(lines[1] ?? "");
      const escaped = JSON.stringify(truncated);
      expect(pemHits(detectInText(`const k=${escaped}`)), name).toEqual(["pem-private-key-header"]);
    }
  });
});
