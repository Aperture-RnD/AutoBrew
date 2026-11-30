/**
 * jest-dom matcher types for Vitest 5. jest-dom 7's bundled augmentation targets the old
 * single-parameter `Assertion<T>`; Vitest 5 exposes `Matchers<R, T>` for custom matchers.
 */
import type { TestingLibraryMatchers } from "@testing-library/jest-dom/matchers";

declare module "vitest" {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- interface merging is the documented way to add matcher types; `any` mirrors jest-dom's own declaration.
  interface Matchers<R = void, T = unknown> extends TestingLibraryMatchers<any, R> {
    readonly __jestDomTarget?: T;
  }
}
