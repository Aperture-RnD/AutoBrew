/**
 * End to end against the REAL local stack (no mocks): the hardened build served over
 * HTTPS (`vite preview --mode local-stack`), the local API (same handlers as the Lambdas),
 * cognito-local behind its TLS proxy (password flow, ADR-0008), DynamoDB Local, Mosquitto
 * and the simulated gateway via the rule-bridge.
 *
 * Flow: register → confirm (emulator admin API: cognito-local has no mailer) → sign in → claim the seeded
 * node A (claim code read at runtime from the ignored seed file, never printed) → live
 * telemetry + gateway status → setMode → the DEVICE-REPORTED state → sign out → protected
 * route redirects. Node A is lent by the demo user for the run and given back afterwards.
 *
 * Also checks the web server's own ADR-0011 guarantees and that the page runs under the
 * local CSP profile without violations.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { localSecurityHeaders } from "../../cloud/local/lib/local-https.ts";
import {
  httpsFetch,
  isTlsRefusal,
  legacyClient,
  plainHttpProbe,
  tlsHandshake,
} from "../../cloud/test/helpers/tls-probe.ts";
import {
  NODE_A,
  accessToken,
  api,
  adminConfirm,
  devCa,
  generatePassword,
  repoRoot,
  seedSecrets,
} from "./local";

test.describe.configure({ mode: "serial" });

const user = { email: `e2e-${Date.now().toString(36)}@e2e.localhost`, pw: generatePassword() };
let registered = false;
let demoToken = "";

test.beforeAll(async () => {
  const demo = seedSecrets().demoUser;
  demoToken = await accessToken(demo.email, demo.password);
  // Lend node A to this run: the demo user releases it (404 = already released by an
  // interrupted earlier run). afterAll gives it back with the seeded claim code.
  const r = await api("DELETE", `/nodes/${NODE_A}`, demoToken);
  expect([204, 404]).toContain(r.status);
});

test.afterAll(async () => {
  if (registered) {
    const t = await accessToken(user.email, user.pw);
    await api("DELETE", `/nodes/${NODE_A}`, t);
  }
  // Give node A back to the demo user with the idempotent seed (not the claim API: that is
  // rate limited to 5 claims / 15 min per user, ADR-0012). It never rotates claim codes.
  const seed = spawnSync(
    process.execPath,
    [path.join(repoRoot, "cloud/local/seed/main.ts"), "--no-history"],
    {
      cwd: repoRoot,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  expect(seed.status).toBe(0);
  const back = await api("GET", `/nodes/${NODE_A}`, demoToken);
  expect(back.status).toBe(200);
});

/** Collects CSP / Trusted Types violations reported by the page. */
function cspViolations(page: Page): string[] {
  const out: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Trusted Type/i.test(m.text())) out.push(m.text());
  });
  return out;
}

/** Opens a main-navigation entry (handles a collapsed menu). */
async function nav(page: Page, name: string) {
  const toggle = page.getByRole("button", { name: "Menu" });
  if (await toggle.isVisible()) await toggle.click();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole(name === "Sign out" ? "button" : "link", { name })
    .click();
}

test("the web server is HTTPS-only with the shared headers and a Host allow-list", async () => {
  const ca = devCa();
  const r = await httpsFetch("https://localhost:5173/", { ca });
  expect(r.status).toBe(200);
  for (const [k, v] of Object.entries(localSecurityHeaders())) expect(r.headers[k], k).toBe(v);
  const config = await httpsFetch("https://localhost:5173/config.json", { ca });
  expect(JSON.parse(config.body)).toMatchObject({
    auth: { authFlow: "USER_PASSWORD_AUTH" },
    features: { mfa: false },
  });
  const foreign = await httpsFetch("https://localhost:5173/", {
    ca,
    headers: { host: "rebind.example" },
  });
  expect(foreign.status).toBe(421);
  // Vite binds "localhost" to whichever loopback address the OS resolves first.
  const addrs = ["127.0.0.1", "::1"];
  const plain = await Promise.all(addrs.map((a) => plainHttpProbe(a, 5173)));
  expect(plain.some((p) => "closed" in p)).toBe(true);
  expect(plain.some((p) => "response" in p)).toBe(false);
  for (const v of ["TLSv1", "TLSv1.1"] as const) {
    const results = await Promise.all(addrs.map((a) => tlsHandshake(a, 5173, legacyClient(v, ca))));
    expect(results.some(isTlsRefusal), v).toBe(true);
    expect(
      results.some((x) => x.ok),
      v,
    ).toBe(false);
  }
});

test("register → sign in → claim → telemetry → setMode acked by the device → sign out", async ({
  page,
}) => {
  const violations = cspViolations(page);

  // Register through the real SignUp API; the app moves on to the confirm-code step.
  await page.goto("/register");
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.pw);
  await page.getByLabel("Confirm password").fill(user.pw);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Confirm your email" })).toBeVisible();
  registered = true;
  // The email step (cognito-local has no mailer, see adminConfirm), then back to sign-in.
  await adminConfirm(user.email);
  await page.getByRole("link", { name: "Back to sign in" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();

  // Sign in (USER_PASSWORD_AUTH through the TLS proxy) → empty dashboard.
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.pw);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Your fermentations" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "No nodes yet" })).toBeVisible();

  // Claim the seeded node A (client-side navigation: tokens live in memory only, so a
  // full page load would end the session by design).
  await nav(page, "Add node");
  await page.getByLabel("Node ID").fill(NODE_A);
  await page.getByLabel("Claim code").fill(seedSecrets().claimCodes[NODE_A] ?? "");
  await page.getByRole("button", { name: "Add node" }).click();
  await expect(page.getByText("It's already reporting.")).toBeVisible();
  await page.getByRole("link", { name: /^Open / }).click();

  // Live telemetry from the simulated node, and the bound gateway's status (ADR-0010).
  await expect(page.getByRole("heading", { level: 2, name: "Latest readings" })).toBeVisible();
  await expect(page.getByText("Online", { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/°C/).first()).toBeVisible();
  await expect(page.getByTestId("gateway-status")).toContainText("Gateway online");

  // setMode → the node's ack → the device-reported mode (never the requested one).
  const manual = page.getByRole("button", { name: "Manual", exact: true });
  await manual.click();
  await expect(page.getByText(/Confirmed by the node/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/The node now reports mode manual/)).toBeVisible();
  await expect(manual).toHaveAttribute("aria-pressed", "true", { timeout: 30_000 });
  await page.getByRole("button", { name: "Automatic", exact: true }).click();
  await expect(page.getByText(/Confirmed by the node: “Switch to automatic mode”/)).toBeVisible({
    timeout: 60_000,
  });

  // Sign out → protected routes redirect to sign-in.
  await nav(page, "Sign out");
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/login\?next=%2Fdashboard/);

  expect(violations).toEqual([]);
});
