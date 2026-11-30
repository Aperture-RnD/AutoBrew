// SPDX-License-Identifier: UNLICENSED
import { defineConfig } from "vitest/config";

/**
 * Two projects:
 *  - `unit`: no network, no containers (runs in `npm test` and CI). Core logic, handlers
 *    against in-memory adapters, JWT verification, the OpenAPI <-> routes contract, and
 *    the CDK synth/cdk-nag assertions.
 *  - `local-stack`: needs `npm run local:up` (broker, DynamoDB Local, cognito-local) and the
 *    dev PKI; run with `npm run test:local -w cloud`.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: [
            "local/test/unit/**/*.test.ts",
            "test/unit/**/*.test.ts",
            "infra/test/**/*.test.ts",
          ],
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: "local-stack",
          environment: "node",
          include: ["local/test/stack/**/*.test.ts", "test/integration/**/*.test.ts"],
          testTimeout: 180_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
