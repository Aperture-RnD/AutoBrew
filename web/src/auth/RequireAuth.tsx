/**
 * Route guard: protected pages render only with a session; otherwise redirect to sign-in
 * with a `next` path. The API enforces auth independently (this is UX, not security).
 */
import { Navigate, Outlet, useLocation } from "react-router";
import { Loading } from "../components/ui";
import { useAuth } from "./AuthContext";

/**
 * Only same-app relative paths are accepted as a post-login destination, so `next` can't
 * be abused as an open redirect (e.g. `//evil.example` or `https://…`).
 */
export function safeNextPath(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\"))
    return "/dashboard";
  for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) < 0x20) return "/dashboard";
  return raw;
}

/** Wraps protected routes. */
export function RequireAuth() {
  const { status } = useAuth();
  const location = useLocation();
  if (status === "loading") return <Loading label="Checking your session…" />;
  if (status === "signedOut") {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  return <Outlet />;
}
