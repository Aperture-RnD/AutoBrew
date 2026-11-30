// SPDX-License-Identifier: UNLICENSED
import { defineConfig } from "vitest/config";

/** Vitest config: Node environment; generous timeouts for the git integration tests. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
