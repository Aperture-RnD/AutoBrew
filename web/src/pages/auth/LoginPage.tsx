/**
 * Sign-in: email + password (SRP via the auth seam; cognito-local's password flow in local
 * dev), then a TOTP step when the account has an authenticator app enrolled and
 * `features.mfa` is on (ADR-0009). Errors are generic so they never reveal whether an
 * account exists.
 */
import { useState } from "react";
import type { SyntheticEvent } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { useAuth } from "../../auth/AuthContext";
import { safeNextPath } from "../../auth/RequireAuth";
import { AuthError, isSixDigitCode, looksLikeEmail } from "../../auth/types";
import { Callout, Field, PageTitle } from "../../components/ui";
import { useFeatures } from "../../config/features";

/** Maps any thrown value to a display message. */
function authMessage(err: unknown): string {
  return err instanceof AuthError ? err.message : new AuthError("unknown").message;
}

export function LoginPage() {
  const auth = useAuth();
  const features = useFeatures();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const [step, setStep] = useState<"password" | "totp">("password");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    email?: string;
    password?: string;
    code?: string;
  }>({});

  if (auth.status === "signedIn") return <Navigate to={next} replace />;

  /** Submits email + password. */
  async function onPassword(e: SyntheticEvent) {
    e.preventDefault();
    const fe: typeof fieldErrors = {};
    if (!looksLikeEmail(email.trim())) fe.email = "Enter the email address you registered with.";
    if (password.length === 0) fe.password = "Enter your password.";
    setFieldErrors(fe);
    if (Object.keys(fe).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await auth.signIn(email.trim(), password);
      if (result.kind === "totpRequired" && !features.mfa) {
        // MFA is off (ADR-0009): the code step is not part of this release's UI. A pool
        // that asks for it anyway is a misconfiguration; never half-sign-in.
        await auth.signOut().catch(() => undefined);
        setError(new AuthError("unsupported_step").message);
      } else if (result.kind === "totpRequired") {
        setPassword("");
        setStep("totp");
      } else if (result.kind === "confirmSignUpRequired") {
        auth.setPendingEmail(email.trim());
        void navigate("/register/confirm");
      } else {
        void navigate(next, { replace: true });
      }
    } catch (err) {
      setError(authMessage(err));
    } finally {
      setBusy(false);
    }
  }

  /** Submits the authenticator code. */
  async function onTotp(e: SyntheticEvent) {
    e.preventDefault();
    if (!isSixDigitCode(code.trim())) {
      setFieldErrors({ code: "Enter the 6-digit code from your authenticator app." });
      return;
    }
    setFieldErrors({});
    setBusy(true);
    setError(null);
    try {
      await auth.confirmTotp(code.trim());
      void navigate(next, { replace: true });
    } catch (err) {
      setError(authMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card auth-card stack">
      <PageTitle title="Sign in">Sign in</PageTitle>
      {auth.signedOutReason === "expired" ? (
        <Callout tone="warning" title="Your session ended" role="status">
          <p>For your security you've been signed out. Please sign in again.</p>
        </Callout>
      ) : null}
      {params.get("confirmed") === "1" && step === "password" ? (
        <Callout tone="ok" role="status">
          <p>Your email is confirmed. Sign in to continue.</p>
        </Callout>
      ) : null}
      {error ? (
        <Callout tone="critical" role="alert">
          <p>{error}</p>
        </Callout>
      ) : null}
      {step === "password" ? (
        <form className="form" onSubmit={(e) => void onPassword(e)} noValidate>
          <Field
            label="Email"
            type="email"
            name="email"
            autoComplete="username"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
            error={fieldErrors.email ?? null}
            required
          />
          <Field
            label="Password"
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
            error={fieldErrors.password ?? null}
            required
          />
          <button type="submit" className="button" disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
          <p className="muted">
            New to AutoBrew? <Link to="/register">Create an account</Link>
          </p>
        </form>
      ) : (
        <form className="form" onSubmit={(e) => void onTotp(e)} noValidate>
          <p>Open your authenticator app and enter the current 6-digit code for AutoBrew.</p>
          <Field
            label="Authentication code"
            name="totp"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
            }}
            error={fieldErrors.code ?? null}
            required
          />
          <button type="submit" className="button" disabled={busy}>
            {busy ? "Verifying…" : "Verify"}
          </button>
        </form>
      )}
    </div>
  );
}
