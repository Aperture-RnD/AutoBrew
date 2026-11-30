// SPDX-License-Identifier: UNLICENSED
import { describe, expect, it } from "vitest";
import { applyAllowlist, AllowlistError, parseAllowlist } from "../src/allowlist.ts";
import { decodeIntelHex, extractStrings, isBinary } from "../src/binary.ts";
import { scanBytes } from "../src/findings.ts";
import { formatTable, toSarif } from "../src/report.ts";
import { archiveBuildOutputReason, forbiddenFileReason } from "../src/rules.ts";
import { scanZip } from "../src/targets.ts";
import { readZip, ZipFormatError } from "../src/zip.ts";
import { FAKES, makeZip } from "./helpers.ts";

/** Wrap data bytes as Intel HEX data records (16 bytes per record) + EOF. */
function toIntelHex(data: Buffer): string {
  const lines: string[] = [];
  for (let off = 0; off < data.length; off += 16) {
    const chunk = data.subarray(off, off + 16);
    const rec = Buffer.concat([
      Buffer.from([chunk.length, (off >> 8) & 0xff, off & 0xff, 0]),
      chunk,
    ]);
    const sum = (0x100 - (rec.reduce((a, b) => a + b, 0) & 0xff)) & 0xff;
    lines.push(
      `:${rec.toString("hex").toUpperCase()}${sum.toString(16).padStart(2, "0").toUpperCase()}`,
    );
  }
  lines.push(":00000001FF");
  return lines.join("\n");
}

describe("forbidden file names", () => {
  it.each([
    "certs/device.pem",
    "gateway-private.pem.key",
    "x/abc-certificate.pem.crt",
    "web/.env",
    "web/.env.local",
    "firmware/gateway-esp32s3/sdkconfig",
    "cloud/cdk.context.json",
    "secrets/dev-ca.json",
    "keys/id_ed25519",
    "store.p12",
  ])("flags %s", (p) => {
    expect(forbiddenFileReason(p)).toBeDefined();
  });

  it.each([
    "secrets/README.md",
    "web/.env.example",
    "firmware/gateway-esp32s3/sdkconfig.defaults",
    "docs/keys.md",
    "src/key.ts",
  ])("allows %s", (p) => {
    expect(forbiddenFileReason(p)).toBeUndefined();
  });

  it("flags build output and binaries for the submission archive", () => {
    expect(archiveBuildOutputReason("web/node_modules/react/index.js")).toBeDefined();
    expect(archiveBuildOutputReason("web/dist/assets/index.js")).toBeDefined();
    expect(archiveBuildOutputReason("cloud/cdk.out/manifest.json")).toBeDefined();
    expect(archiveBuildOutputReason("firmware/node/zephyr.hex")).toBeDefined();
    expect(archiveBuildOutputReason("web/src/main.tsx")).toBeUndefined();
  });
});

describe("binary strings extraction", () => {
  it("detects binaries and extracts printable runs with offsets", () => {
    const buf = Buffer.concat([
      Buffer.from([0, 1, 2, 0]),
      Buffer.from("hello-world", "latin1"),
      Buffer.from([0, 255]),
    ]);
    expect(isBinary(buf)).toBe(true);
    expect(extractStrings(buf)).toEqual([{ offset: 4, text: "hello-world" }]);
  });

  it("finds a secret baked into a firmware .bin and reports its byte offset", () => {
    const fake = FAKES["aws-access-key-id"]?.();
    const img = Buffer.concat([
      Buffer.alloc(100, 0),
      Buffer.from(fake?.secret ?? "", "latin1"),
      Buffer.alloc(50, 0xff),
    ]);
    const [f] = scanBytes({ path: "firmware/gw/build/app.bin", source: "artifact" }, img);
    expect(f).toMatchObject({ ruleId: "aws-access-key-id", offset: 100 });
    expect(JSON.stringify(f)).not.toContain(fake?.secret);
  });

  it("decodes Intel HEX and finds a secret inside the image", () => {
    const fake = FAKES["aws-iot-endpoint"]?.();
    const data = Buffer.concat([
      Buffer.alloc(8, 0),
      Buffer.from(fake?.secret ?? "", "latin1"),
      Buffer.alloc(8, 0),
    ]);
    const hex = toIntelHex(data);
    expect(decodeIntelHex(hex)).toEqual(data);
    const found = scanBytes(
      { path: "firmware/node/zephyr.hex", source: "artifact" },
      Buffer.from(hex),
    );
    expect(found.map((f) => f.ruleId)).toContain("aws-iot-endpoint");
  });
});

describe("zip scanning", () => {
  it("reads stored and deflated entries", () => {
    const zip = makeZip([
      { name: "a.txt", data: Buffer.from("alpha") },
      { name: "b.txt", data: Buffer.from("beta ".repeat(100)), deflate: true },
    ]);
    const entries = readZip(zip);
    expect(entries.map((e) => [e.name, e.data.toString()])).toEqual([
      ["a.txt", "alpha"],
      ["b.txt", "beta ".repeat(100)],
    ]);
  });

  it("finds secrets and build output inside a submission zip, stripping the prefix", () => {
    const fake = FAKES["github-token"]?.();
    const zip = makeZip([
      { name: "AutoBrew/README.md", data: Buffer.from("# AutoBrew\n") },
      {
        name: "AutoBrew/cloud/src/x.ts",
        data: Buffer.from(`const t = "${fake?.secret ?? ""}";\n`),
        deflate: true,
      },
      {
        name: "AutoBrew/web/node_modules/left-pad/index.js",
        data: Buffer.from("module.exports = 1;\n"),
      },
    ]);
    const r = scanZip(zip, { forbidBuildOutput: true, displayName: "submission/AutoBrew.zip" });
    expect(r.findings.map((f) => [f.ruleId, f.path])).toEqual([
      ["github-token", "cloud/src/x.ts"],
      ["archive-build-output", "web/node_modules/left-pad/index.js"],
    ]);
    expect(r.findings[0]?.container).toBe("submission/AutoBrew.zip");
  });

  it("rejects non-zip and encrypted input (fail closed)", () => {
    expect(() => readZip(Buffer.from("not a zip at all, definitely not"))).toThrow(ZipFormatError);
    const zip = makeZip([{ name: "s.txt", data: Buffer.from("x") }]);
    const cdStart = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt16LE(0x801, cdStart + 8); // set the "encrypted" flag
    expect(() => readZip(zip)).toThrow(/encrypted/);
  });
});

describe("allowlist", () => {
  const entry = {
    path: "docs/x.md",
    rule: "jwt",
    fingerprint: "a".repeat(24),
    justification: "Documented sample token, not valid anywhere.",
  };

  it("accepts a well-formed entry and suppresses exact matches only", () => {
    const entries = parseAllowlist({ entries: [entry] });
    const base = {
      ruleId: "jwt",
      path: "docs/x.md",
      source: "tree",
      preview: "p",
      fingerprint: "a".repeat(24),
    };
    const { kept, suppressed } = applyAllowlist(
      [base, { ...base, path: "docs/y.md" }, { ...base, fingerprint: "b".repeat(24) }],
      entries,
    );
    expect(suppressed).toHaveLength(1);
    expect(kept).toHaveLength(2);
  });

  it.each([
    ["wildcard path", { ...entry, path: "docs/*.md" }],
    ["directory path", { ...entry, path: "docs/" }],
    ["unknown rule", { ...entry, rule: "nope" }],
    ["bad fingerprint", { ...entry, fingerprint: "xyz" }],
    ["short justification", { ...entry, justification: "ok" }],
    ["unknown field", { ...entry, extra: 1 }],
    ["backslash path", { ...entry, path: "docs\\x.md" }],
  ])("rejects %s", (_n, bad) => {
    expect(() => parseAllowlist({ entries: [bad] })).toThrow(AllowlistError);
  });
});

describe("reports", () => {
  const f = {
    ruleId: "jwt",
    path: "a/b.ts",
    line: 3,
    column: 7,
    source: "tree",
    preview: "eyJh**** (90 chars)",
    fingerprint: "c".repeat(24),
  };

  it("renders a table with masked previews", () => {
    const t = formatTable([f]);
    expect(t).toContain("a/b.ts:3:7");
    expect(t).toContain("eyJh****");
  });

  it("emits SARIF 2.1.0 with rules, locations, and fingerprints", () => {
    const sarif = toSarif([f], "0.1.0") as {
      version: string;
      runs: { tool: { driver: { rules: { id: string }[] } }; results: Record<string, unknown>[] }[];
    };
    expect(sarif.version).toBe("2.1.0");
    const run = sarif.runs[0];
    expect(run?.tool.driver.rules.map((r) => r.id)).toContain("jwt");
    expect(run?.results[0]).toMatchObject({
      ruleId: "jwt",
      level: "error",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: "a/b.ts" },
            region: { startLine: 3, startColumn: 7 },
          },
        },
      ],
      partialFingerprints: { "secretFingerprint/v1": "c".repeat(24) },
    });
  });
});
