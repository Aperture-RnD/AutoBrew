// SPDX-License-Identifier: UNLICENSED
import { defineConfig } from "vitest/config";

/** Vitest config: Node environment; openssl-driven tests need generous timeouts on Windows. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
  },
});
