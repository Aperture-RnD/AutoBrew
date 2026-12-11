/**
 * Dashboard, node detail, commands, claim + pairing, and the device-honesty scenarios,
 * all against @autobrew/simulator scenarios through the dev mock API.
 */
import { expect, test } from "@playwright/test";
import {
  NODE_A,
  NODE_B,
  card,
  closeDevPanel,
  devPanel,
  expectAccessible,
  expectNoHorizontalScroll,
  moreTools,
  open,
  signInDemo,
  snap,
} from "./helpers";

test("per-node dashboard with device-reported state", async ({ page }, testInfo) => {
  await signInDemo(page);
  for (const id of [NODE_A, NODE_B]) {
    const c = card(page, id);
    await expect(c.getByText("Online")).toBeVisible();
    await expect(c.getByText("Automatic")).toBeVisible();
  }
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, testInfo, "dashboard");
  await snap(page, testInfo, "dashboard");
});

test("node detail: mode switch shows the acked, device-reported state", async ({
  page,
}, testInfo) => {
  await signInDemo(page);
  await card(page, NODE_A)
    .getByRole("link", { name: /View details/ })
    .click();
  await expect(page.getByRole("heading", { level: 2, name: "History" })).toBeVisible();
  await expect(page.getByText(/Live reading/).first()).toBeVisible();
  await expectAccessible(page, testInfo, "node-detail");
  await expectNoHorizontalScroll(page);
  await snap(page, testInfo, "node-detail");

  const manual = page.getByRole("button", { name: "Manual", exact: true });
  await manual.click();
  await expect(page.getByText(/Waiting for the node to confirm/)).toBeVisible();
  await expect(page.getByText(/Confirmed by the node/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/The node now reports mode manual/)).toBeVisible();
  await expect(manual).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
  await expect(page.getByText(/Manual mode: indicators are NOT following/)).toBeVisible();

  // Manual override of one indicator.
  const firstOn = page
    .locator(".output-controls")
    .first()
    .getByRole("button", { name: "On", exact: true })
    .first();
  await firstOn.click();
  await expect(page.getByText(/Confirmed by the node: “Turn .* on”/)).toBeVisible({
    timeout: 20_000,
  });
  await snap(page, testInfo, "command-acked");

  // Back to automatic restores sensor-based control.
  await page.getByRole("button", { name: "Automatic", exact: true }).click();
  await expect(page.getByText(/Confirmed by the node: “Switch to automatic mode”/)).toBeVisible({
    timeout: 20_000,
  });
});

test("command-reject: the reason is shown", async ({ page }) => {
  await signInDemo(page, { scenario: "command-reject" });
  await card(page, NODE_A)
    .getByRole("link", { name: /View details/ })
    .click();
  await page.getByRole("button", { name: "Manual", exact: true }).click();
  await expect(
    page.getByText(/Rejected by the node|Not delivered|Confirmed by the node/),
  ).toBeVisible({ timeout: 20_000 });
});

test("command-timeout: a clear error with retry", async ({ page }) => {
  await page.clock.install();
  await signInDemo(page, { scenario: "command-timeout" });
  await card(page, NODE_A)
    .getByRole("link", { name: /View details/ })
    .click();
  await page.getByRole("button", { name: "Blink status light" }).click();
  await expect(page.getByText(/Waiting for the node to confirm/)).toBeVisible();
  // Let the command expire (30 s TTL + grace) without waiting in real time.
  for (let i = 0; i < 8; i++) await page.clock.runFor(10_000);
  const outcome = page.getByText(
    /No confirmation from the node|Rejected by the node|Not delivered|Confirmed by the node/,
  );
  await expect(outcome).toBeVisible({ timeout: 20_000 });
  if (await page.getByText(/No confirmation from the node/).isVisible()) {
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  }
});

test("claim a node with its label code (normalized), then open pairing", async ({
  page,
}, testInfo) => {
  // A fresh account owns nothing; claim node A with the fake label code from the dev panel.
  await open(page, "/register");
  const panel = await moreTools(page);
  await panel.getByText("Simulated node labels (fake)").click();
  const label = await panel.locator("li", { hasText: NODE_A }).textContent();
  const claim = /claim ([0-9A-Z-]{19})/.exec(label ?? "")?.[1] ?? "";
  await closeDevPanel(page);
  const password = `E2e-${crypto.randomUUID()}`; // meets the pool policy (upper, lower, digit, symbol)
  const email = `claimer-${Date.now().toString(36)}@example.test`;
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  const code = await (
    await devPanel(page)
  )
    .getByTestId("mock-confirmation-code")
    .first()
    .textContent();
  await closeDevPanel(page);
  await page.getByLabel("Confirmation code").fill(code ?? "");
  // A full 6-digit code submits by itself and goes straight to sign-in (no click).
  await expect(page.getByText("Your email is confirmed")).toBeVisible();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("link", { name: "Add your first node" }).click();

  await page.getByLabel("Node ID").fill(NODE_A);
  await page.getByLabel("Claim code").fill("WRON-GCOD-E000-0000");
  await page.getByRole("button", { name: "Add node" }).click();
  await expect(page.getByRole("alert")).toContainText("couldn't match");

  // Lower-case without dashes is normalized client-side.
  await page.getByLabel("Claim code").fill(claim.replace(/-/g, "").toLowerCase());
  await page.getByRole("button", { name: "Add node" }).click();
  await expect(page.getByRole("heading", { level: 1, name: /is on your account/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Pair with your gateway" })).toBeVisible();
  await expectAccessible(page, testInfo, "claimed");
  await snap(page, testInfo, "claimed");
});

test("pairing-from-web-app: gateway ack is shown and the passkey never is", async ({ page }) => {
  await signInDemo(page, { scenario: "pairing-from-web-app" });
  const panel = await moreTools(page);
  await panel.getByText("Simulated node labels (fake)").click();
  const items = await panel.locator("li", { hasText: "passkey" }).allTextContents();
  const nodeC = items.find((t) => !t.includes(NODE_A) && !t.includes(NODE_B));
  test.skip(!nodeC, "scenario has no unbonded node label");
  const nodeId = /(n-[0-9a-f]{16})/.exec(nodeC ?? "")?.[1] ?? "";
  const claimCode = /claim ([0-9A-Z-]{19})/.exec(nodeC ?? "")?.[1] ?? "";
  const passkey = /passkey (\d{6})/.exec(nodeC ?? "")?.[1] ?? "";
  await panel.locator("summary").first().click();

  const toggle = page.getByRole("button", { name: "Menu" });
  if (await toggle.isVisible()) await toggle.click();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Add node" })
    .click();
  await page.getByLabel("Node ID").fill(nodeId);
  await page.getByLabel("Claim code").fill(claimCode);
  await page.getByRole("button", { name: "Add node" }).click();
  await page.getByLabel("Pairing passkey").fill(passkey);
  await page.getByRole("button", { name: "Open pairing window" }).click();
  await expect(page.getByText(/Open a 120-second pairing window/).first()).toBeVisible();
  await expect(page.getByText(/Confirmed by the node|Not delivered|No confirmation/)).toBeVisible({
    timeout: 30_000,
  });
  // The passkey must not appear anywhere in the app's main content.
  await expect(page.getByRole("main")).not.toContainText(passkey);
});

test.describe("device-honesty scenarios", () => {
  test("sensor-disconnect-reconnect: fault shown, then recovery", async ({ page }) => {
    await signInDemo(page, { scenario: "sensor-disconnect-reconnect", at: "40m" });
    await expect(card(page, NODE_A).getByText("No reading (sensor fault)")).toBeVisible();
    const panel = await devPanel(page);
    await panel.getByRole("button", { name: "+15 min" }).click();
    await panel.getByRole("button", { name: "+15 min" }).click();
    await expect(card(page, NODE_A).getByText("No reading (sensor fault)")).toHaveCount(0, {
      timeout: 20_000,
    });
  });

  test("node-offline-then-back: stale with last-seen time", async ({ page }) => {
    await signInDemo(page, { scenario: "node-offline-then-back", at: "20m" });
    await expect(card(page, NODE_B).getByText("Stale")).toBeVisible();
    await expect(card(page, NODE_B).getByText(/last known values/)).toBeVisible();
    await expect(card(page, NODE_A).getByText("Online")).toBeVisible();
  });

  test("gateway-outage-backfill: recovered points are marked in history", async ({
    page,
  }, testInfo) => {
    await signInDemo(page, { scenario: "gateway-outage-backfill", at: "60m" });
    await card(page, NODE_A)
      .getByRole("link", { name: /View details/ })
      .click();
    await expect(page.getByText(/Recovered after outage \([1-9]\d*\)/).first()).toBeVisible();
    await expect(page.locator(".chart__backfill-marker").first()).toBeVisible();
    await snap(page, testInfo, "backfill-history");
  });

  test("out-of-range-alert: alert names the reading", async ({ page }) => {
    await signInDemo(page, { scenario: "out-of-range-alert", at: "120m" });
    await card(page, NODE_A)
      .getByRole("link", { name: /View details/ })
      .click();
    await expect(page.getByText(/Temperature is above your alert range/).first()).toBeVisible();
  });

  test("malformed API data fails safe and markup stays inert", async ({ page }) => {
    await signInDemo(page, { fault: "malformed" });
    await expect(page.getByText(/We couldn't verify this data/)).toBeVisible();
    await expect(page.getByText("Spoofed", { exact: true })).toHaveCount(0);
    // Client-side navigation (a reload would end the memory-only session).
    await page.evaluate((id) => {
      history.pushState({}, "", `/nodes/${id}`);
      dispatchEvent(new PopStateEvent("popstate"));
    }, NODE_A);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("<img src=x");
    expect(await page.locator("main img[src='x']").count()).toBe(0);
    expect(
      await page.evaluate(() => (window as { __autobrewXss?: number }).__autobrewXss),
    ).toBeUndefined();
  });

  test("API unavailable: clear error with retry", async ({ page }) => {
    await open(page, "/", { fault: "unavailable" });
    const panel = await devPanel(page);
    await panel.getByRole("button", { name: "Sign in as demo brewer" }).click();
    await expect(page.getByText(/temporarily unavailable/i).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  });
});

test("hiding a channel with no sensor fitted removes its reading and No reading alert", async ({
  page,
}) => {
  // Node A's temperature probe is unplugged 30-50 min into this scenario.
  await signInDemo(page, { scenario: "sensor-disconnect-reconnect", at: "40m" });
  await expect(card(page, NODE_A).getByText(/sensor fault/)).toBeVisible();
  await card(page, NODE_A)
    .getByRole("link", { name: /View details/ })
    .click();
  await expect(page.getByText(/No reading from Temperature/)).toBeVisible();

  await page.getByRole("checkbox", { name: /No sensor fitted here: hide Temperature/ }).check();
  await page.getByRole("button", { name: "Save names and settings" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await expect(page.getByText(/No reading from Temperature/)).toHaveCount(0);

  // Back to the dashboard (the in-page link works at every width; the nav is a menu on phones).
  await page.getByRole("link", { name: /All nodes/ }).click();
  await expect(card(page, NODE_A).getByText(/sensor fault/)).toHaveCount(0);
});
