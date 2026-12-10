/** Account flows against the dev mock identity provider (same states as Cognito). */
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { closeDevPanel, devPanel, expectAccessible, moreTools, open } from "./helpers";

/** `features.mfa` of the config the e2e build serves (TOTP cases run only when it's on). */
const MFA_ON =
  (
    JSON.parse(
      readFileSync(
        process.env.AUTOBREW_WEB_CONFIG ?? new URL("../mock-public/config.json", import.meta.url),
        "utf8",
      ),
    ) as { features?: { mfa?: boolean } }
  ).features?.mfa === true;

/** A throwaway passphrase generated per run (never a real credential). */
// Meets the deployed pool policy: 16+ chars, upper, lower, digit, symbol.
const passphrase = () => `E2e-${crypto.randomUUID()}`;

/** Registers and confirms a fresh account, returning its email. */
async function registerAndConfirm(page: Page, password: string) {
  const email = `brewer-${Date.now().toString(36)}@example.test`;
  await open(page, "/register");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Confirm your email" })).toBeVisible();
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
  return email;
}

/** Signs in with email + password. */
async function signIn(page: Page, email: string, password: string) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/** Opens the account menu entry (handles the collapsed phone menu). */
async function nav(page: Page, name: string) {
  const toggle = page.getByRole("button", { name: "Menu" });
  if (await toggle.isVisible()) await toggle.click();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole(name === "Sign out" ? "button" : "link", { name })
    .click();
}

test("register → confirm → sign in → empty dashboard → sign out", async ({ page }, testInfo) => {
  const password = passphrase();
  const email = await registerAndConfirm(page, password);
  await signIn(page, email, password);
  await expect(page.getByRole("heading", { level: 1, name: "Your fermentations" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "No nodes yet" })).toBeVisible();
  await expectAccessible(page, testInfo, "dashboard-empty");
  await nav(page, "Sign out");
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
});

test("wrong password gives a generic message", async ({ page }) => {
  await open(page, "/login");
  await signIn(page, "nobody@example.test", passphrase());
  await expect(page.getByRole("alert")).toContainText("don't match");
});

test("optional TOTP MFA: enrol, then sign-in requires the code", async ({ page }) => {
  // ADR-0009: the TOTP UI exists only while `features.mfa` is on in the served config.
  test.skip(!MFA_ON, "features.mfa is off in mock-public/config.json (ADR-0009)");
  const password = passphrase();
  const email = await registerAndConfirm(page, password);
  await signIn(page, email, password);
  await nav(page, "Account");
  await page.getByRole("button", { name: "Set up two-factor authentication" }).click();
  const code = await (await devPanel(page)).getByTestId("mock-totp-code").textContent();
  await closeDevPanel(page);
  await page.getByLabel("Code from your app").fill(code ?? "");
  await page.getByRole("button", { name: "Turn on" }).click();
  await expect(page.getByText("Two-factor authentication is on")).toBeVisible();
  await page.getByRole("main").getByRole("button", { name: "Sign out" }).click();
  await signIn(page, email, password);
  await expect(page.getByLabel("Authentication code")).toBeVisible();
  const code2 = await (await devPanel(page)).getByTestId("mock-totp-code").textContent();
  await closeDevPanel(page);
  await page.getByLabel("Authentication code").fill(code2 ?? "");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Your fermentations" })).toBeVisible();
});

test("a revoked session sends the user back to sign-in with an explanation", async ({ page }) => {
  await open(page, "/");
  const panel = await devPanel(page);
  await panel.getByRole("button", { name: "Sign in as demo brewer" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Your fermentations" })).toBeVisible();
  await (await moreTools(page)).getByRole("button", { name: "Expire session" }).click();
  // The next API call (immediate refetch or the 10 s poll) gets a 401.
  await expect(page.getByText("Your session ended")).toBeVisible({ timeout: 25_000 });
});
