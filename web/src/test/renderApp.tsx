/**
 * Test harness: renders the real app routes against the simulator-backed mock API (MSW in
 * Node), signed in as the dev demo brewer, at a chosen scenario and point in its timeline.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { ApiProvider } from "../api/ApiContext";
import { createQueryClient, routes } from "../App";
import { AuthProvider } from "../auth/AuthContext";
import { FeaturesProvider } from "../config/features";
import { DEFAULT_FEATURES, type FeatureFlags } from "../config/runtimeConfig";
import { mockAuth } from "../mocks/auth/mockAuth";
import { mockControl, type ApiFault } from "../mocks/control";

/** Absolute API base in jsdom (Node's fetch can't resolve relative URLs). */
export const TEST_API = `${globalThis.location.origin}/api/v1`;

export const NODE_A = "n-51a0000000000001";
export const NODE_B = "n-51a0000000000002";

const MIN = 60_000;

/** Renders `path` with the given scenario state. */
export async function renderApp(
  path: string,
  opts: {
    scenario?: string;
    atMin?: number;
    fault?: ApiFault;
    signedIn?: boolean;
    features?: FeatureFlags;
  } = {},
) {
  mockControl.setApiFault(opts.fault ?? "none");
  mockControl.select(opts.scenario ?? "normal-ale-fermentation", (opts.atMin ?? 360) * MIN);
  await mockAuth.signOut();
  if (opts.signedIn ?? true) mockAuth.devSignInAsDemo();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const queryClient = createQueryClient({ retryDelayMs: 0 });
  const utils = render(
    <FeaturesProvider features={opts.features ?? DEFAULT_FEATURES}>
      <QueryClientProvider client={queryClient}>
        <AuthProvider
          service={mockAuth}
          onSessionEnd={() => {
            queryClient.clear();
          }}
        >
          <ApiProvider baseUrl={TEST_API}>
            <RouterProvider router={router} />
          </ApiProvider>
        </AuthProvider>
      </QueryClientProvider>
    </FeaturesProvider>,
  );
  return { ...utils, router, queryClient };
}
