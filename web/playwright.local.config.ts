/**
 * Playwright e2e against the REAL local stack (`npm run test:e2e:local`). Needs
 * `npm run local:up`; global-setup starts the local API, rule-bridge and simulated gateway
 * if they aren't running. The app is the hardened `--mode local-stack` build served over HTTPS
 * by `vite preview --mode local-stack` with the shared security headers (ADR-0011).
 *
 * Browser trust without touching the OS trust store and without disabling verification:
 * Chromium is told to accept exactly the public keys of the two local HTTPS leaf
 * certificates (web/API leaf and the cognito TLS proxy leaf), by SPKI hash. Any other
 * certificate, or these names with another key, is still rejected.
 *
 * Traces, screenshots and videos are OFF: the flow types a generated password and a
 * seeded claim code, which must never land in test artifacts.
 */
import { X509Certificate, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const devca = process.env.AUTOBREW_DEVCA_DIR ?? path.join(repoRoot, "secrets", "devca");

/** base64(SHA-256(SubjectPublicKeyInfo)) of a PEM certificate (Chromium's SPKI pin format). */
function spkiPin(certPath: string): string {
  if (!existsSync(certPath)) {
    throw new Error(`${certPath} missing: run npm run local:up (it runs npm run devca)`);
  }
  const spki = new X509Certificate(readFileSync(certPath)).publicKey.export({
    type: "spki",
    format: "der",
  });
  return createHash("sha256").update(spki).digest("base64");
}

const pins = [
  spkiPin(path.join(devca, "localhost.crt")),
  spkiPin(path.join(devca, "tls-proxy", "server.crt")),
].join(",");

export default defineConfig({
  testDir: "./e2e-local",
  outputDir: "./test-results-local",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["list"]],
  timeout: 180_000,
  expect: { timeout: 20_000 },
  globalSetup: "./e2e-local/global-setup.ts",
  use: {
    baseURL: "https://localhost:5173",
    trace: "off",
    screenshot: "off",
    video: "off",
    launchOptions: { args: [`--ignore-certificate-errors-spki-list=${pins}`] },
  },
  projects: [
    {
      name: "local-stack",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: {
    command: "npm run build:local && npm run preview:local",
    // TCP readiness only: Playwright's HTTP probe would need TLS verification relaxed.
    port: 5173,
    reuseExistingServer: !process.env.CI,
    timeout: 240_000,
  },
});
