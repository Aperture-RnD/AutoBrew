/**
 * Assistant page on the simulator mocks (production bundle + strict CSP): questions about
 * one node, both nodes and an unanswerable one, and markup in a device name that must stay
 * inert text in the answer and the citations.
 */
import { expect, test, type Page } from "@playwright/test";
import {
  NODE_A,
  NODE_B,
  card,
  expectAccessible,
  expectNoHorizontalScroll,
  signInDemo,
  snap,
} from "./helpers";

/** Opens the assistant from node A's page (works at every viewport width). */
async function openAssistantFromNodeA(page: Page) {
  await card(page, NODE_A)
    .getByRole("link", { name: /View details/ })
    .click();
  await page.getByRole("link", { name: "Ask the assistant about this node" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Assistant" })).toBeVisible();
}

/** Asks a question and returns the newest answer's locator. */
async function ask(page: Page, question: string) {
  await page.getByRole("textbox", { name: "Question" }).fill(question);
  await page.getByRole("button", { name: "Ask" }).click();
  const latest = page.locator(".assistant-log > li").first();
  await expect(latest.getByTestId("assistant-answer")).toBeVisible({ timeout: 15_000 });
  await expect(latest.locator(".assistant-question")).toHaveText(question);
  return latest;
}

test("answers about node A, then both nodes, with cited values", async ({ page }, testInfo) => {
  await signInDemo(page);
  await openAssistantFromNodeA(page);
  await expect(page.getByLabel("Nodes")).toHaveValue(NODE_A);

  const a = await ask(page, "What is the temperature?");
  await expect(a.getByTestId("assistant-answer")).toContainText(NODE_A);
  await expect(a.getByTestId("assistant-answer")).not.toContainText(NODE_B);

  await page.getByLabel("Nodes").selectOption("all");
  const both = await ask(page, "What is the temperature of each fermenter?");
  const text = both.getByTestId("assistant-answer");
  await expect(text).toContainText(NODE_A);
  await expect(text).toContainText(NODE_B);
  await expect(both.getByRole("heading", { name: "Data used" })).toBeVisible();
  await expect(both.locator(".assistant-values dd", { hasText: /degC$/ }).first()).toBeVisible();
  await expect(both.getByText(/^Model: /)).toBeVisible();

  await expectNoHorizontalScroll(page);
  await expectAccessible(page, testInfo, "assistant");
  await snap(page, testInfo, "assistant");
});

test("says when the data doesn't support an answer", async ({ page }) => {
  await signInDemo(page);
  await openAssistantFromNodeA(page);
  await page.getByLabel("Nodes").selectOption("all");
  const x = await ask(page, "What will the weather be tomorrow?");
  await expect(x.getByTestId("assistant-answer")).toHaveText(/^The data doesn't support that\./);
  await expect(x.getByText("Not answered from your data")).toBeVisible();
  await expect(x.getByRole("heading", { name: "Data used" })).toHaveCount(0);
});

test("markup in a device name stays inert text in the answer", async ({ page }) => {
  const markup = '<img src=x onerror="window.__autobrewXss=1">Ale';
  await signInDemo(page);
  await card(page, NODE_A)
    .getByRole("link", { name: /View details/ })
    .click();
  await page.getByLabel("Node name").fill(markup);
  await page.getByRole("button", { name: "Save names" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.getByRole("link", { name: "Ask the assistant about this node" }).click();
  const x = await ask(page, "What is the temperature?");
  await expect(x.getByTestId("assistant-answer")).toContainText(markup);
  await expect(x.locator(".assistant-cites a")).toHaveText(markup);
  await expect(x.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as { __autobrewXss?: number }).__autobrewXss)).toBe(
    undefined,
  );
});
