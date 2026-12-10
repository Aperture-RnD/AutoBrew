/**
 * DEV-ONLY: starts the MSW service worker in the browser and applies `?scenario=`, `?at=`
 * and `?fault=` from the URL.
 * Loaded through a dynamic import guarded by `__AUTOBREW_DEV_TOOLS__`, so it never ships
 * in production.
 */
import { setupWorker } from "msw/browser";
import { createHandlers } from "./api/handlers";
import {
  API_FAULTS,
  DEFAULT_ELAPSED_MS,
  mockControl,
  parseDuration,
  type ApiFault,
} from "./control";

/** Under the app's base path, so the demo's worker scope is /demo/ and never the real app. */
const WORKER_URL = `${import.meta.env.BASE_URL}mockServiceWorker.js`;

interface TrustedTypePolicyFactoryLike {
  createPolicy(name: string, rules: { createScriptURL?: (input: string) => string }): unknown;
}

/**
 * Under the strict CSP, Trusted Types guard `serviceWorker.register()`. This `default`
 * policy (allowed only by the dev-tools CSP) permits exactly the mock worker URL and
 * rejects everything else.
 */
function installTrustedTypesPolicy(): void {
  const tt = (globalThis as { trustedTypes?: TrustedTypePolicyFactoryLike }).trustedTypes;
  if (!tt) return;
  try {
    tt.createPolicy("default", {
      createScriptURL: (input) => {
        if (new URL(input, location.origin).href === new URL(WORKER_URL, location.origin).href)
          return input;
        throw new TypeError("Blocked by AutoBrew dev Trusted Types policy");
      },
    });
  } catch {
    // Policy already exists (hot reload), fine.
  }
}

/** Starts the mock API. Resolves once the worker controls the page. */
export async function startMockApi(apiBaseUrl: string): Promise<void> {
  // Deterministic entry points for demos and e2e tests: ?scenario=<name>&at=<40m>&fault=<…>
  const q = new URLSearchParams(location.search);
  const scenario = q.get("scenario");
  if (scenario)
    mockControl.select(scenario, parseDuration(q.get("at") ?? "") ?? DEFAULT_ELAPSED_MS);
  const fault = q.get("fault");
  if (fault && (API_FAULTS as readonly string[]).includes(fault))
    mockControl.setApiFault(fault as ApiFault);
  installTrustedTypesPolicy();
  const worker = setupWorker(...createHandlers(apiBaseUrl, mockControl));
  await worker.start({
    serviceWorker: { url: WORKER_URL },
    onUnhandledRequest: "bypass",
    quiet: true,
  });
}
