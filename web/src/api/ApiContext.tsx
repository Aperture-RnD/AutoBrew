/**
 * Provides the typed endpoints to components. The client is bound to the auth seam so
 * every request carries a fresh in-memory access token and a 401 ends the session.
 */
import { createContext, use, useMemo } from "react";
import type { ReactNode } from "react";
import { useAuth } from "../auth/AuthContext";
import { createApiClient } from "./client";
import { createEndpoints, type Endpoints } from "./endpoints";

const ApiContext = createContext<Endpoints | null>(null);

/** Wires the API client to the current auth service. */
export function ApiProvider({ baseUrl, children }: { baseUrl: string; children: ReactNode }) {
  const { service, handleUnauthorized } = useAuth();
  const endpoints = useMemo(
    () =>
      createEndpoints(
        createApiClient({
          baseUrl,
          getAccessToken: () => service.getAccessToken(),
          onUnauthorized: handleUnauthorized,
        }),
      ),
    [baseUrl, service, handleUnauthorized],
  );
  return <ApiContext value={endpoints}>{children}</ApiContext>;
}

/** Returns the API endpoints; must be used inside {@link ApiProvider}. */
export function useApi(): Endpoints {
  const api = use(ApiContext);
  if (!api) throw new Error("useApi must be used inside <ApiProvider>");
  return api;
}
