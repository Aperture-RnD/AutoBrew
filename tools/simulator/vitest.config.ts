import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Tests run against the shared SOURCE (no build step needed), exactly like shared's own
 * tests; the published package resolves `@autobrew/shared` to its built `dist/`.
 */
export default defineConfig({
  resolve: {
    alias: { '@autobrew/shared': fileURLToPath(new URL('../../shared/src/index.ts', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
