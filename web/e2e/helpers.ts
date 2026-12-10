/** Shared Playwright helpers: scenario entry, dev-panel actions, and axe checks. */
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type TestInfo } from "@playwright/test";

export const NODE_A = "n-51a0000000000001";
export const NODE_B = "n-51a0000000000002";

/** Opens `path` with a simulator scenario pinned at `at` (e.g. `40m`) and optional API fault. */
export async function open(
  page: Page,
  path: string,
  q: { scenario?: string; at?: string; fault?: string } = {},
) {
  const params = new URLSearchParams();
  params.set("scenario", q.scenario ?? "normal-ale-fermentation");
  if (q.at) params.set("at", q.at);
  if (q.fault) params.set("fault", q.fault);
  await page.goto(`${path}?${params.toString()}`);
  // The app renders after loading config + starting the mock worker; wait for it.
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

/** Opens the dev tools panel (idempotent). */
export async function devPanel(page: Page) {
  const panel = page.getByTestId("dev-panel");
  if ((await panel.getAttribute("open")) === null) await panel.locator("summary").first().click();
  return panel;
}

/** Opens the panel's "More tools" section (error simulation, inbox, labels); idempotent. */
export async function moreTools(page: Page) {
  const panel = await devPanel(page);
  const more = panel.locator("details.dev-panel__more");
  if ((await more.getAttribute("open")) === null) await more.locator("summary").first().click();
  return panel;
}

/** Collapses the dev tools panel so it doesn't cover the page on small screens. */
export async function closeDevPanel(page: Page) {
  const panel = page.getByTestId("dev-panel");
  if ((await panel.getAttribute("open")) !== null) await panel.locator("summary").first().click();
}

/** Signs in as the demo brewer via the dev panel and lands on the dashboard. */
export async function signInDemo(page: Page, q: Parameters<typeof open>[2] = {}) {
  await open(page, "/", q);
  const panel = await devPanel(page);
  await panel.getByRole("button", { name: "Sign in as demo brewer" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Your fermentations" })).toBeVisible();
  await panel.locator("summary").first().click(); // collapse so it doesn't cover content
}

/** The dashboard card for a node. */
export function card(page: Page, nodeId: string) {
  return page.locator("article", { hasText: nodeId });
}

/** Runs axe (WCAG 2.0/2.1 A + AA) and fails on any violation. */
export async function expectAccessible(page: Page, testInfo: TestInfo, label: string) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  if (results.violations.length > 0) {
    await testInfo.attach(`axe-${label}.json`, {
      body: JSON.stringify(results.violations, null, 2),
      contentType: "application/json",
    });
  }
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
    `axe violations on ${label}`,
  ).toEqual([]);
}

/** Asserts the page has no horizontal scroll at the current viewport. */
export async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
}

/** Saves a full-page screenshot under test-results/screens (not committed). */
export async function snap(page: Page, testInfo: TestInfo, name: string) {
  await page.screenshot({
    path: `test-results/screens/${testInfo.project.name}-${name}.png`,
    fullPage: true,
  });
}
