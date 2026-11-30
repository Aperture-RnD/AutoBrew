import { describe, expect, it } from "vitest";
import { PASSWORD_MIN_LENGTH, passwordProblem } from "./types";

/** Builds a password of `n` characters that satisfies every class rule. */
const valid = (n: number) => "Aa1!".padEnd(n, "x");

describe("passwordProblem (mirrors the deployed Cognito policy)", () => {
  it("accepts 16+ characters with upper, lower, digit and symbol", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(16);
    expect(passwordProblem(valid(16))).toBeNull();
    expect(passwordProblem("Brew day is 3 weeks out!")).toBeNull();
  });

  it("names the first rule broken", () => {
    expect(passwordProblem(valid(15))).toMatch(/at least 16/);
    expect(passwordProblem(valid(257))).toMatch(/at most 256/);
    expect(passwordProblem("aa1!".padEnd(16, "x"))).toMatch(/upper-case/);
    expect(passwordProblem("AA1!".padEnd(16, "X"))).toMatch(/lower-case/);
    expect(passwordProblem("Aab!".padEnd(16, "x"))).toMatch(/number/);
    expect(passwordProblem("Aa1b".padEnd(16, "x"))).toMatch(/symbol/);
  });
});
