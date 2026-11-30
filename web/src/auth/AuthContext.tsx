/**
 * React binding for the auth seam: holds session state and exposes the flows to pages.
 * Pages never touch tokens; the API client asks the service for one per request.
 */
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { AuthService, AuthUser, SignInResult } from "./types";

/** Why the user is signed out (drives the message on the sign-in page). */
export type SignedOutReason = "expired" | "signedOut" | null;

export interface AuthContextValue {
  readonly status: "loading" | "signedOut" | "signedIn";
  readonly user: AuthUser | null;
  readonly service: AuthService;
  readonly signedOutReason: SignedOutReason;
  /** Email waiting for its confirmation code (register → confirm hand-off, never persisted). */
  readonly pendingEmail: string | null;
  setPendingEmail: (email: string | null) => void;
  signIn: (email: string, password: string) => Promise<SignInResult>;
  confirmTotp: (code: string) => Promise<void>;
  signOut: () => Promise<void>;
  /** Called by the API client on HTTP 401: the session is gone or revoked. */
  handleUnauthorized: () => void;
  /** Re-reads the session from the service (e.g. after a dev-tools sign-in). */
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface AuthProviderProps {
  readonly service: AuthService;
  /** Clears cached user data (e.g. the query cache) whenever the session ends. */
  readonly onSessionEnd: () => void;
  readonly children: ReactNode;
}

/** Provides auth state for the whole app. */
export function AuthProvider({ service, onSessionEnd, children }: AuthProviderProps) {
  const [status, setStatus] = useState<AuthContextValue["status"]>("loading");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [signedOutReason, setSignedOutReason] = useState<SignedOutReason>(null);
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  // Guards against a burst of parallel 401s each triggering a sign-out.
  const endingRef = useRef(false);

  /** Re-reads the current user from the service and updates state. */
  const refresh = useCallback(async () => {
    const u = await service.currentUser();
    setUser(u);
    setStatus(u ? "signedIn" : "signedOut");
    if (u) endingRef.current = false;
  }, [service]);

  // Restore any in-memory session once at startup (setState only in the async callback).
  useEffect(() => {
    let live = true;
    void service.currentUser().then((u) => {
      if (!live) return;
      setUser(u);
      setStatus(u ? "signedIn" : "signedOut");
    });
    return () => {
      live = false;
    };
  }, [service]);

  /** Ends the local session and wipes cached data. */
  const endSession = useCallback(
    (reason: SignedOutReason) => {
      setUser(null);
      setStatus("signedOut");
      setSignedOutReason(reason);
      onSessionEnd();
    },
    [onSessionEnd],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      service,
      signedOutReason,
      pendingEmail,
      setPendingEmail,
      refresh,
      async signIn(email, password) {
        const result = await service.signIn(email, password);
        if (result.kind === "signedIn") {
          setSignedOutReason(null);
          await refresh();
        }
        return result;
      },
      async confirmTotp(code) {
        await service.confirmTotp(code);
        setSignedOutReason(null);
        await refresh();
      },
      async signOut() {
        try {
          await service.signOut();
        } finally {
          endSession("signedOut");
        }
      },
      handleUnauthorized() {
        if (endingRef.current) return;
        endingRef.current = true;
        void service
          .signOut()
          .catch(() => undefined)
          .finally(() => {
            endSession("expired");
          });
      },
    }),
    [status, user, service, signedOutReason, pendingEmail, refresh, endSession],
  );

  return <AuthContext value={value}>{children}</AuthContext>;
}

/** Accesses auth state; must be used inside {@link AuthProvider}. */
export function useAuth(): AuthContextValue {
  const ctx = use(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
