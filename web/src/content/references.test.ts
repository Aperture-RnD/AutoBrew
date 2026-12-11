import { describe, expect, it } from "vitest";
import pkg from "../../package.json";
import cloudPkg from "../../../cloud/package.json";
import { REFERENCES } from "./references";

describe("References page", () => {
  it("lists every web dependency (definition of done)", () => {
    const listed = new Set(
      REFERENCES.flatMap((g) => g.items.flatMap((r) => (r.npmPackage ? [r.npmPackage] : []))),
    );
    const deps = [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)];
    expect(deps.filter((d) => !listed.has(d))).toEqual([]);
  });

  it("lists every cloud backend library", () => {
    const listed = new Set(REFERENCES.flatMap((g) => g.items.flatMap((r) => r.packages ?? [])));
    const deps = [...Object.keys(cloudPkg.dependencies), ...Object.keys(cloudPkg.devDependencies)];
    // Workspace packages, shared lint/test tooling (listed under Development and testing
    // tools) and Node's own types are not separate third-party backend libraries.
    const shared = new Set([
      "@autobrew/shared",
      "@autobrew/simulator",
      "zod",
      "@eslint/js",
      "@types/node",
      "eslint",
      "globals",
      "prettier",
      "typescript",
      "typescript-eslint",
      "vitest",
    ]);
    expect(deps.filter((d) => !shared.has(d) && !listed.has(d))).toEqual([]);
  });

  it("credits AI tools", () => {
    expect(REFERENCES.some((g) => g.title === "AI tools" && g.items.length > 0)).toBe(true);
  });
});
