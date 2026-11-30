/**
 * Playwright e2e configuration. Tests run against the e2e build (`dist-e2e/`: production
 * bundle + dev tools) served by `vite preview` WITH the strict CSP and Trusted Types
 * headers from csp.ts, so the hardened build itself is what gets tested, at phone, tablet
 * and desktop widths.
 */
import { defineConfig, devices } from "@playwright/test";

const PORT = 4173;

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: `http://localhost:${String(PORT)}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    serviceWorkers: "allow",
  },
  projects: [
    {
      name: "phone-375",
      use: { ...devices["Desktop Chrome"], viewport: { width: 375, height: 812 } },
    },
    {
      name: "tablet-768",
      use: { ...devices["Desktop Chrome"], viewport: { width: 768, height: 1024 } },
    },
    {
      name: "desktop-1280",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: {
    command: "npm run build:e2e && npm run preview:e2e",
    url: `http://localhost:${String(PORT)}/config.json`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
