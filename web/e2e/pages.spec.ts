/** Project pages: navigation, responsiveness, accessibility, and CSP compliance. */
import { expect, test } from "@playwright/test";
import { expectAccessible, expectNoHorizontalScroll, open, snap } from "./helpers";

const PAGES = [
  { path: "/", heading: "AutoBrew: Fermentation Monitor" },
  { path: "/architecture", heading: "How AutoBrew works" },
  { path: "/team", heading: "The team" },
  { path: "/references", heading: "References" },
  { path: "/login", heading: "Sign in" },
  { path: "/register", heading: "Create your AutoBrew account" },
];

test.describe("public pages", () => {
  for (const p of PAGES) {
    test(`${p.path} renders, fits the viewport and passes axe`, async ({ page }, testInfo) => {
      const cspViolations: string[] = [];
      page.on("console", (m) => {
        if (/Content Security Policy|Trusted Type/i.test(m.text())) cspViolations.push(m.text());
      });
      await open(page, p.path);
      await expect(page.getByRole("heading", { level: 1, name: p.heading })).toBeVisible();
      await expectNoHorizontalScroll(page);
      await expectAccessible(page, testInfo, p.path);
      await snap(page, testInfo, p.path === "/" ? "home" : p.path.slice(1));
      expect(cspViolations).toEqual([]);
    });
  }

  test("navigation works at every width (menu button on small screens)", async ({ page }) => {
    await open(page, "/");
    const toggle = page.getByRole("button", { name: "Menu" });
    if (await toggle.isVisible()) {
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
    }
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Team" })
      .click();
    await expect(page).toHaveTitle(/Team/);
    // The Architecture page is in the menu (project pages requirement).
    if (await toggle.isVisible()) await toggle.click();
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Architecture" })
      .click();
    await expect(page).toHaveTitle(/Architecture/);
  });

  test("security headers are served with the build", async ({ request }) => {
    const res = await request.get("/");
    const csp = res.headers()["content-security-policy"] ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("require-trusted-types-for 'script'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    const html = await res.text();
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/); // no inline scripts
    expect(html).not.toMatch(/<style|style=/);
  });

  test("protected pages redirect to sign-in", async ({ page }) => {
    await open(page, "/dashboard");
    await expect(page).toHaveURL(/\/login\?next=%2Fdashboard/);
  });
});
