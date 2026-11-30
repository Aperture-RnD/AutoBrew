#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * Local stack lifecycle, cross-platform (no bash/PowerShell):
 *
 *   node cloud/local/stack/stack.ts up      shared build (if needed) → devca → TLS proxy config → compose up --wait → seed
 *   node cloud/local/stack/stack.ts down    compose down (named volumes kept)
 *   node cloud/local/stack/stack.ts reset   compose down -v + delete .docker-data/ runtime files
 *   node cloud/local/stack/stack.ts status  compose ps
 *
 * Exposed as `npm run local:up|down|reset|status`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { localEnv, REPO_ROOT } from "../lib/env.ts";

const COMPOSE = ["compose", "-f", join(REPO_ROOT, "docker-compose.yml")];

/**
 * Runs a command inheriting stdio; returns its exit code. `npm` is a .cmd shim on Windows,
 * which Node only spawns through a shell; args here are fixed constants, never user input.
 */
function run(cmd: string, args: string[]): number {
  const shell = cmd === "npm" && process.platform === "win32";
  const r = spawnSync(cmd, args, { cwd: REPO_ROOT, stdio: "inherit", windowsHide: true, shell });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

/** Fails fast with a clear message when the Docker daemon isn't reachable. */
function requireDocker(): void {
  const r = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (r.status !== 0) {
    throw new Error(
      "Docker daemon not reachable. Start Docker Desktop (WSL2 backend), then retry.",
    );
  }
}

/** `up`: everything needed for a working stack, idempotently. */
async function up(): Promise<void> {
  requireDocker();
  if (!existsSync(join(REPO_ROOT, "shared", "dist", "index.js"))) {
    if (run("npm", ["run", "build:shared"]) !== 0) throw new Error("shared build failed");
  }
  // Idempotent: keeps existing certs, re-issues only what changed (e.g. LAN IP).
  if (
    run(process.execPath, [join(REPO_ROOT, "tools", "devca", "src", "cli.ts"), "--quiet"]) !== 0
  ) {
    throw new Error("devca failed");
  }
  // The cognito TLS proxy's nginx.conf is rendered from the shared HTTPS policy (ADR-0011).
  const { writeProxyConfig } = await import("../tls-proxy/render.ts");
  console.log(`TLS proxy config: ${writeProxyConfig()}`);
  if (run("docker", [...COMPOSE, "up", "-d", "--wait", "--wait-timeout", "180"]) !== 0) {
    throw new Error("containers did not become healthy; see: docker compose logs");
  }
  const { seed } = await import("../seed/seed.ts");
  await seed();
  console.log("\nLocal stack is up. Next: npm run local:bridge (rule-bridge, foreground).");
}

/** Entry point. */
async function main(): Promise<void> {
  const cmd = process.argv[2];
  switch (cmd) {
    case "up":
      await up();
      return;
    case "down":
      requireDocker();
      process.exitCode = run("docker", [...COMPOSE, "down"]);
      return;
    case "reset":
      requireDocker();
      // Deletes the broker session store, DynamoDB data and cognito users. The dev PKI in
      // secrets/devca is kept (re-flashing hardware is expensive); delete it by hand to rotate.
      process.exitCode = run("docker", [...COMPOSE, "down", "-v", "--remove-orphans"]);
      for (const f of ["rule-bridge", "local-env.json"])
        rmSync(join(localEnv.dataDir, f), { recursive: true, force: true });
      return;
    case "status":
      requireDocker();
      process.exitCode = run("docker", [...COMPOSE, "ps"]);
      return;
    default:
      throw new Error(`usage: stack.ts up|down|reset|status (got ${String(cmd)})`);
  }
}

main().catch((err: unknown) => {
  console.error(`local stack: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
