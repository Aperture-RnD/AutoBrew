/** Providers and routes. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Suspense, lazy, useCallback, useState, type ComponentType } from "react";
import { createBrowserRouter, Outlet, RouterProvider } from "react-router";
import { ApiProvider } from "./api/ApiContext";
import { AuthProvider } from "./auth/AuthContext";
import { RequireAuth } from "./auth/RequireAuth";
import type { AuthService } from "./auth/types";
import { Layout } from "./components/Layout";
import { FeaturesProvider } from "./config/features";
import type { RuntimeConfig } from "./config/runtimeConfig";
import { HomePage } from "./pages/HomePage";
import { NotFoundPage } from "./pages/NotFoundPage";

/**
 * Loads a page module on first visit (route-level code splitting), so the first download
 * holds only the shell, the home page and what every page shares. Each chunk is a
 * same-origin script, so the strict CSP (`script-src 'self'`) still applies unchanged.
 * Layout wraps the outlet in Suspense and shows a loading line while a chunk downloads.
 */
function lazyPage<K extends string>(
  load: () => Promise<Record<K, ComponentType>>,
  name: K,
): ComponentType {
  return lazy(async (): Promise<{ default: ComponentType }> => ({ default: (await load())[name] }));
}

const AccountPage = lazyPage(() => import("./pages/AccountPage"), "AccountPage");
const ArchitecturePage = lazyPage(() => import("./pages/ArchitecturePage"), "ArchitecturePage");
const AssistantPage = lazyPage(() => import("./pages/AssistantPage"), "AssistantPage");
const ConfirmPage = lazyPage(() => import("./pages/auth/ConfirmPage"), "ConfirmPage");
const LoginPage = lazyPage(() => import("./pages/auth/LoginPage"), "LoginPage");
const RegisterPage = lazyPage(() => import("./pages/auth/RegisterPage"), "RegisterPage");
const ClaimNodePage = lazyPage(() => import("./pages/ClaimNodePage"), "ClaimNodePage");
const DashboardPage = lazyPage(() => import("./pages/DashboardPage"), "DashboardPage");
const NodeDetailPage = lazyPage(() => import("./pages/NodeDetailPage"), "NodeDetailPage");
const ReferencesPage = lazyPage(() => import("./pages/ReferencesPage"), "ReferencesPage");
const TeamPage = lazyPage(() => import("./pages/TeamPage"), "TeamPage");

/** Dev tools panel: the import exists only in dev-tools builds (dead code in production). */
const DevPanel = __AUTOBREW_DEV_TOOLS__ ? lazy(() => import("./dev/DevPanel")) : null;

/** Route tree (exported for tests, which use a memory router). */
export const routes = [
  {
    element: <Layout />,
    children: [
      { path: "/", element: <HomePage /> },
      { path: "/architecture", element: <ArchitecturePage /> },
      { path: "/team", element: <TeamPage /> },
      { path: "/references", element: <ReferencesPage /> },
      { path: "/login", element: <LoginPage /> },
      { path: "/register", element: <RegisterPage /> },
      { path: "/register/confirm", element: <ConfirmPage /> },
      {
        element: <RequireAuth />,
        children: [
          { path: "/dashboard", element: <DashboardPage /> },
          { path: "/nodes/claim", element: <ClaimNodePage /> },
          { path: "/nodes/:nodeId", element: <NodeDetailPage /> },
          { path: "/assistant", element: <AssistantPage /> },
          { path: "/account", element: <AccountPage /> },
        ],
      },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
];

/**
 * Wraps routes with the dev panel when enabled. The panel sits in the normal page flow
 * above the site header, not floating over the page, so it can never cover a card or a
 * button at any screen width.
 */
function WithDevTools({ enabled }: { enabled: boolean }) {
  return (
    <>
      {__AUTOBREW_DEMO__ ? (
        // Plain <a> (not a router Link): it leaves the /demo/ app for the real site.
        <p className="demo-banner" role="note">
          Demo mode: simulated data, no real devices. <a href="/">Go to the real AutoBrew site</a>
        </p>
      ) : null}
      {enabled && DevPanel ? (
        <Suspense fallback={null}>
          <DevPanel />
        </Suspense>
      ) : null}
      <Outlet />
    </>
  );
}

/** Creates the query client used by the app. */
export function createQueryClient(opts: { retryDelayMs?: number } = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 2_000,
        refetchOnWindowFocus: true,
        ...(opts.retryDelayMs === undefined ? {} : { retryDelay: opts.retryDelayMs }),
      },
      mutations: { retry: false },
    },
  });
}

/** Root component. */
export function App({ config, auth }: { config: RuntimeConfig; auth: AuthService }) {
  const [queryClient] = useState(createQueryClient);
  const [router] = useState(() =>
    createBrowserRouter(
      [{ element: <WithDevTools enabled={config.mocks === true} />, children: routes }],
      // "/demo" in the demo build, so its links and routes stay under /demo/.
      { basename: import.meta.env.BASE_URL.replace(/\/$/, "") || "/" },
    ),
  );
  // Never leave one user's device data cached for the next session.
  const onSessionEnd = useCallback(() => {
    queryClient.clear();
  }, [queryClient]);

  return (
    <FeaturesProvider features={config.features}>
      <QueryClientProvider client={queryClient}>
        <AuthProvider service={auth} onSessionEnd={onSessionEnd}>
          <ApiProvider baseUrl={config.apiBaseUrl}>
            <RouterProvider router={router} />
          </ApiProvider>
        </AuthProvider>
      </QueryClientProvider>
    </FeaturesProvider>
  );
}
