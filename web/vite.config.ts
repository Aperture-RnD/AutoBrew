/**
 * Vite + Vitest configuration for the AutoBrew SPA.
 *
 * Every local web server is HTTPS-only (ADR-0011): dev certificate from `npm run devca`,
 * the shared TLS policy and security headers (cloud/infra/lib/http-security.ts via
 * server/devServer.ts), Vite's Host check (DNS-rebinding defense). No plain-HTTP fallback:
 * without the certificate the server refuses to start and says how to fix it.
 *
 * Modes:
 *  - `vite` (dev server, https://localhost:5173): dev tools ON with the simulator mocks
 *    (`mock-public/config.json`, or `AUTOBREW_WEB_CONFIG`).
 *  - `vite --mode local-stack`: dev server against the LOCAL STACK (local API + cognito-local via
 *    its TLS proxy); `/config.json` is generated from `.docker-data/local-env.json`.
 *  - `vite build` (production → `dist/`): dev tools compiled OUT (`__AUTOBREW_DEV_TOOLS__` is
 *    `false`), so mocks, the password flow and non-Cognito issuers can't be used; no
 *    `config.json` / mock worker is emitted (deployment supplies `config.json`).
 *  - `vite build --mode e2e` (→ `dist-e2e/`) + `vite preview --mode e2e`: production-like
 *    bundle WITH dev tools under the strict CSP for the simulator Playwright suite
 *    (http://localhost:4173, mock backend only).
 *  - `vite build --mode local-stack` (→ `dist-local/`) + `vite preview --mode local-stack`: the hardened
 *    bundle over HTTPS on https://localhost:5173 against the local stack, for
 *    `npm run test:e2e:local`.
 */
/// <reference types="vitest/config" />
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import {
  allowedHosts,
  devHttpsOptions,
  devServerHeaders,
  e2eMockHeaders,
  hostAllowListPlugin,
  localPreviewHeaders,
  localRuntimeConfig,
} from "./server/devServer.ts";

const webRoot = path.dirname(fileURLToPath(import.meta.url));

/** Files that exist only in dev-tools builds (never in production `dist/`). */
const MOCK_PUBLIC_DIR = path.join(webRoot, "mock-public");
const MOCK_PUBLIC_FILES = ["mockServiceWorker.js", "config.json"] as const;

/** React Refresh's fixed inline preamble (hashed into the dev-server CSP, never 'unsafe-inline'). */
const REACT_REFRESH_PREAMBLE = (react as unknown as { preambleCode: string }).preambleCode.replace(
  "__BASE__",
  "/",
);

/**
 * Serves (dev) or emits (e2e build) the dev-only public files: the MSW service worker and
 * the runtime config. In `local` mode `/config.json` is generated from the local stack's
 * non-secret identifiers on every request (dev and preview) and never emitted into a build.
 */
function devOnlyPublicFiles(local: boolean): Plugin {
  const read = (name: string): Buffer | string => {
    if (name === "config.json" && local) return JSON.stringify(localRuntimeConfig());
    const override = process.env.AUTOBREW_WEB_CONFIG;
    if (name === "config.json" && override) return readFileSync(path.resolve(override));
    return readFileSync(path.join(MOCK_PUBLIC_DIR, name));
  };
  const serve = (
    req: { url?: string | undefined },
    res: {
      setHeader(k: string, v: string): void;
      end(b: Buffer | string): void;
      statusCode: number;
    },
    next: () => void,
  ) => {
    const name = (req.url ?? "").split("?")[0]?.replace(/^\//, "") ?? "";
    if (!(MOCK_PUBLIC_FILES as readonly string[]).includes(name)) {
      next();
      return;
    }
    let body: Buffer | string;
    try {
      body = read(name);
    } catch (err) {
      // Fail closed with a clear, non-secret message (the app shows its config error screen).
      res.statusCode = 503;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(err instanceof Error ? err.message : "configuration unavailable");
      return;
    }
    res.setHeader(
      "Content-Type",
      name.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/json",
    );
    res.setHeader("Cache-Control", "no-store");
    res.end(body);
  };
  return {
    name: "autobrew-dev-only-public-files",
    configureServer(server) {
      server.middlewares.use(serve);
    },
    configurePreviewServer(server) {
      // Local preview: config comes from the running stack, not from the build output.
      if (local) server.middlewares.use(serve);
    },
    generateBundle() {
      if (local) return;
      for (const name of MOCK_PUBLIC_FILES) {
        this.emitFile({ type: "asset", fileName: name, source: read(name) });
      }
    },
  };
}

export default defineConfig(({ command, mode, isPreview }) => {
  const isE2e = mode === "e2e";
  const isLocal = mode === "local-stack";
  // Dev tools exist only on the dev server, in unit tests, and in the e2e/local builds.
  const devTools = command === "serve" || isE2e || isLocal;
  const isTest = process.env.VITEST !== undefined;
  // HTTPS for every server except the mock e2e preview and unit tests (no server there).
  const needsTls = !isTest && ((command === "serve" && !isPreview) || (isPreview && isLocal));
  const https = needsTls ? devHttpsOptions() : undefined;

  return {
    // Host allow-list first, so a foreign Host never reaches any other middleware.
    plugins: [hostAllowListPlugin(), react(), devTools ? devOnlyPublicFiles(isLocal) : null],
    define: {
      __AUTOBREW_DEV_TOOLS__: JSON.stringify(devTools),
    },
    resolve: {
      // One zod copy (the web's patched version) for the app and the shared schemas.
      dedupe: ["zod"],
    },
    server: {
      host: "localhost",
      port: 5173,
      strictPort: true,
      allowedHosts: allowedHosts(),
      ...(https && !isTest
        ? {
            https,
            headers: devServerHeaders({ preambleCode: REACT_REFRESH_PREAMBLE, mocks: !isLocal }),
          }
        : {}),
    },
    preview: isLocal
      ? {
          host: "localhost",
          port: 5173,
          strictPort: true,
          allowedHosts: allowedHosts(),
          ...(https ? { https } : {}),
          headers: localPreviewHeaders(),
        }
      : {
          host: "localhost",
          port: 4173,
          strictPort: true,
          allowedHosts: allowedHosts(),
          headers: e2eMockHeaders(),
        },
    build: {
      outDir: isE2e ? "dist-e2e" : isLocal ? "dist-local" : "dist",
      emptyOutDir: true,
      sourcemap: isE2e,
      // No inline data: URIs (CSP img-src/font-src 'self') and no injected preload polyfill.
      assetsInlineLimit: 0,
      modulePreload: { polyfill: false },
      target: "es2023",
    },
    test: {
      environment: "jsdom",
      setupFiles: ["./src/test/setup.ts"],
      include: ["src/**/*.test.{ts,tsx}", "server/**/*.test.ts"],
      restoreMocks: true,
      testTimeout: 30_000,
    },
  };
});
