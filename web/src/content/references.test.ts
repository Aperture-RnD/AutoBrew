import { describe, expect, it } from "vitest";
import pkg from "../../package.json";
import { REFERENCES } from "./references";

describe("References page", () => {
  it("lists every web dependency (CLAUDE.md definition of done)", () => {
    const listed = new Set(
      REFERENCES.flatMap((g) => g.items.flatMap((r) => (r.npmPackage ? [r.npmPackage] : []))),
    );
    const deps = [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)];
    expect(deps.filter((d) => !listed.has(d))).toEqual([]);
  });

  it("credits AI tools", () => {
    expect(REFERENCES.some((g) => g.title === "AI tools" && g.items.length > 0)).toBe(true);
  });
});
