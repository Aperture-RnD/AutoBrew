// SPDX-License-Identifier: UNLICENSED
/**
 * Integration tests against throwaway git repositories in the OS temp dir.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { checkCommitMessage } from "../src/commit-msg.ts";
import { runHook } from "../src/claude-hook.ts";
import { revRangesFromPrePush } from "../src/pre-push.ts";
import {
  scanArtifacts,
  scanHistory,
  scanStaged,
  scanTree,
  unquoteGitPath,
} from "../src/targets.ts";
import { FAKES, gitIn, tempRepo } from "./helpers.ts";

const SILENT = { out: () => undefined, err: () => undefined };

let repo: { dir: string; cleanup: () => void };
beforeEach(() => {
  repo = tempRepo();
  writeFileSync(join(repo.dir, "README.md"), "# clean\n");
  writeFileSync(join(repo.dir, ".gitignore"), "ignored.txt\n");
  gitIn(repo.dir, ["add", "."]);
  gitIn(repo.dir, ["commit", "-q", "-m", "chore: init"]);
});
afterEach(() => {
  repo.cleanup();
});

describe("staged / tree", () => {
  it("blocks a staged secret, then passes once it is unstaged", async () => {
    const fake = FAKES["aws-access-key-id"]?.();
    writeFileSync(join(repo.dir, "config.ts"), `export const k = "${fake?.secret ?? ""}";\n`);
    gitIn(repo.dir, ["add", "config.ts"]);
    const staged = scanStaged(repo.dir);
    expect(staged.findings.map((f) => [f.ruleId, f.path, f.line])).toEqual([
      ["aws-access-key-id", "config.ts", 1],
    ]);
    expect(await main(["staged", "--root", repo.dir], SILENT)).toBe(1);
    gitIn(repo.dir, ["rm", "-q", "--cached", "config.ts"]);
    rmSync(join(repo.dir, "config.ts"));
    expect(await main(["staged", "--root", repo.dir], SILENT)).toBe(0);
  });

  it("scans the INDEX version, not the working copy", () => {
    const fake = FAKES["github-token"]?.();
    writeFileSync(join(repo.dir, "a.txt"), `${fake?.text ?? ""}\n`);
    gitIn(repo.dir, ["add", "a.txt"]);
    writeFileSync(join(repo.dir, "a.txt"), "cleaned on disk but not re-staged\n");
    expect(scanStaged(repo.dir).findings.map((f) => f.ruleId)).toEqual(["github-token"]);
  });

  it("flags a force-added forbidden file", () => {
    writeFileSync(join(repo.dir, ".env"), "EMPTY=1\n");
    gitIn(repo.dir, ["add", "-f", ".env"]);
    expect(scanStaged(repo.dir).findings.map((f) => f.ruleId)).toEqual(["forbidden-file"]);
  });

  it("tree scan respects .gitignore but includes untracked files", () => {
    const fake = FAKES["llm-api-key"]?.();
    writeFileSync(join(repo.dir, "ignored.txt"), `${fake?.text ?? ""}\n`);
    expect(scanTree(repo.dir).findings).toEqual([]);
    writeFileSync(join(repo.dir, "untracked.txt"), `${fake?.text ?? ""}\n`);
    expect(scanTree(repo.dir).findings.map((f) => f.path)).toEqual(["untracked.txt"]);
  });

  it("honours the reviewed allowlist and writes SARIF", async () => {
    const fake = FAKES["jwt"]?.();
    writeFileSync(join(repo.dir, "doc.md"), `${fake?.text ?? ""}\n`);
    const [f] = scanTree(repo.dir).findings;
    const sarif = join(repo.dir, "out", "scan.sarif");
    expect(await main(["tree", "--root", repo.dir, "--sarif", sarif], SILENT)).toBe(1);
    mkdirSync(join(repo.dir, "tools/secret-scan"), { recursive: true });
    writeFileSync(
      join(repo.dir, "tools/secret-scan/allowlist.json"),
      JSON.stringify({
        entries: [
          {
            path: "doc.md",
            rule: "jwt",
            fingerprint: f?.fingerprint,
            justification: "Test fixture token generated at runtime.",
          },
        ],
      }),
    );
    expect(await main(["tree", "--root", repo.dir], SILENT)).toBe(0);
  });

  it("exits 2 on a malformed allowlist (fail closed)", async () => {
    mkdirSync(join(repo.dir, "tools/secret-scan"), { recursive: true });
    writeFileSync(
      join(repo.dir, "tools/secret-scan/allowlist.json"),
      JSON.stringify({ entries: [{ path: "*", rule: "jwt" }] }),
    );
    expect(await main(["tree", "--root", repo.dir], SILENT)).toBe(2);
  });
});

describe("history", () => {
  it("finds a secret that was committed and later deleted, with its original line", async () => {
    const fake = FAKES["stripe-key"]?.();
    writeFileSync(
      join(repo.dir, "billing.ts"),
      `// header\n// more\nconst k = "${fake?.secret ?? ""}";\n`,
    );
    gitIn(repo.dir, ["add", "billing.ts"]);
    gitIn(repo.dir, ["commit", "-q", "-m", "feat: billing"]);
    gitIn(repo.dir, ["rm", "-q", "billing.ts"]);
    gitIn(repo.dir, ["commit", "-q", "-m", "fix: remove key"]);
    expect(scanTree(repo.dir).findings).toEqual([]);
    const r = await scanHistory(repo.dir);
    expect(r.scanned).toBe(3);
    expect(r.findings.map((f) => [f.ruleId, f.path, f.line])).toEqual([
      ["stripe-key", "billing.ts", 3],
    ]);
    expect(r.findings[0]?.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("scans commit messages and forbidden file names in history", async () => {
    const fake = FAKES["slack-token"]?.();
    writeFileSync(join(repo.dir, "server.key"), "binary-ish\n");
    gitIn(repo.dir, ["add", "-f", "server.key"]);
    gitIn(repo.dir, ["commit", "-q", "-m", `chore: add\n\nuse ${fake?.secret ?? ""}`]);
    const ids = (await scanHistory(repo.dir)).findings.map((f) => `${f.ruleId}:${f.path}`).sort();
    expect(ids).toEqual(["forbidden-file:server.key", "slack-token:<commit-message>"]);
  });

  it("limits the scan to a revision range", async () => {
    const base = gitIn(repo.dir, ["rev-parse", "HEAD"]).trim();
    const fake = FAKES["npm-token"]?.();
    writeFileSync(join(repo.dir, "n.txt"), `${fake?.text ?? ""}\n`);
    gitIn(repo.dir, ["add", "n.txt"]);
    gitIn(repo.dir, ["commit", "-q", "-m", "chore: n"]);
    expect((await scanHistory(repo.dir, [`${base}..HEAD`])).findings).toHaveLength(1);
    expect((await scanHistory(repo.dir, [base])).findings).toHaveLength(0);
  });

  it("unquotes git C-style paths", () => {
    expect(unquoteGitPath('"a\\tb"')).toBe("a\tb");
    expect(unquoteGitPath('"caf\\303\\251.txt"')).toBe("café.txt");
    expect(unquoteGitPath("plain.txt")).toBe("plain.txt");
  });
});

describe("artifacts", () => {
  it("scans web/dist even though it is git-ignored, and firmware images", () => {
    const fake = FAKES["google-api-key"]?.();
    mkdirSync(join(repo.dir, "web/dist/assets"), { recursive: true });
    writeFileSync(join(repo.dir, "web/dist/assets/index.js"), `const k="${fake?.secret ?? ""}";`);
    mkdirSync(join(repo.dir, "firmware/gw/build"), { recursive: true });
    const aws = FAKES["aws-access-key-id"]?.();
    writeFileSync(
      join(repo.dir, "firmware/gw/build/app.bin"),
      Buffer.concat([Buffer.alloc(16), Buffer.from(aws?.secret ?? ""), Buffer.alloc(16)]),
    );
    const r = scanArtifacts(repo.dir);
    expect(r.findings.map((f) => [f.ruleId, f.path]).sort()).toEqual([
      ["aws-access-key-id", "firmware/gw/build/app.bin"],
      ["google-api-key", "web/dist/assets/index.js"],
    ]);
    expect(r.warnings.join("\n")).toContain("cloud/cdk.out");
  });
});

describe("git hook logic", () => {
  it.each([
    ["feat(gateway): buffer readings offline", true],
    ["fix: handle reconnect", true],
    ["feat(api)!: drop v0 routes", true],
    ['Revert "feat: x"', true],
    ["Merge branch 'main'", true],
    ["Added stuff", false],
    ["feat:missing space", false],
    ["Feat: wrong case", false],
  ])("commit-msg %s -> ok=%s", (header, ok) => {
    expect(checkCommitMessage(`${header}\n\nbody\n# comment line`).length === 0).toBe(ok);
  });

  it("commit-msg rejects secrets in the message", () => {
    const fake = FAKES["github-token"]?.();
    const problems = checkCommitMessage(`fix: rotate\n\nold token ${fake?.secret ?? ""}`);
    expect(problems.join("\n")).toMatch(/github-token/);
    expect(problems.join("\n")).not.toContain(fake?.secret);
  });

  it("pre-push turns stdin into revision ranges", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const z = "0".repeat(40);
    expect(
      revRangesFromPrePush(
        [
          `refs/heads/x ${a} refs/heads/x ${b}`,
          `refs/heads/new ${a} refs/heads/new ${z}`,
          `(delete) ${z} refs/heads/old ${b}`,
        ].join("\n"),
      ),
    ).toEqual([[`${b}..${a}`], [a, "--not", "--remotes"]]);
  });
});

describe("Claude PreToolUse blocker", () => {
  const projectDir = resolve(import.meta.dirname, "../../..");

  /** Build a PreToolUse payload as Claude Code sends it. */
  const payload = (tool: string, input: Record<string, unknown>): string =>
    JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: tool,
      tool_input: input,
      cwd: projectDir,
    });

  it("denies a Write containing a fake key (exit 2, masked reason)", () => {
    const fake = FAKES["aws-access-key-id"]?.();
    const d = runHook(
      payload("Write", { file_path: join(projectDir, "x.ts"), content: fake?.text }),
      projectDir,
    );
    expect(d.exitCode).toBe(2);
    expect(d.message).toContain("aws-access-key-id");
    expect(d.message).not.toContain(fake?.secret);
  });

  it("checks Edit new_string and every MultiEdit edit; allows clean content", () => {
    const fake = FAKES["llm-api-key"]?.();
    expect(
      runHook(
        payload("Edit", { file_path: "a.ts", old_string: "x", new_string: fake?.text }),
        projectDir,
      ).exitCode,
    ).toBe(2);
    expect(
      runHook(
        payload("MultiEdit", {
          file_path: "a.ts",
          edits: [{ new_string: "ok" }, { new_string: fake?.text }],
        }),
        projectDir,
      ).exitCode,
    ).toBe(2);
    expect(
      runHook(payload("Write", { file_path: "a.ts", content: "export const x = 1;\n" }), projectDir)
        .exitCode,
    ).toBe(0);
    expect(runHook(payload("Read", { file_path: "a.ts" }), projectDir).exitCode).toBe(0);
  });

  it("the real hook script blocks via stdin JSON with exit code 2", () => {
    const fake = FAKES["github-token"]?.();
    const script = join(projectDir, "tools/hooks/claude/block-secrets.mjs");
    const r = spawnSync(process.execPath, [script], {
      input: payload("Write", { file_path: join(projectDir, "leak.ts"), content: fake?.text }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("github-token");
    expect(r.stderr).not.toContain(fake?.secret);
    const ok = spawnSync(process.execPath, [script], {
      input: payload("Write", { file_path: join(projectDir, "ok.ts"), content: "const a = 1;\n" }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    });
    expect(ok.status).toBe(0);
  });
});
