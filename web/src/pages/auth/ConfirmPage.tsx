/**
 * Email confirmation step after registration. After confirming, the user signs in again
 * (the password is never kept in memory between steps).
 */
import { useState } from "react";
import type { SyntheticEvent } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../../auth/AuthContext";
import { AuthError, isSixDigitCode, looksLikeEmail } from "../../auth/types";
import { Callout, Field, PageTitle } from "../../components/ui";

export function ConfirmPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState(auth.pendingEmail ?? "");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [fe, setFe] = useState<{ email?: string; code?: string }>({});

  /** Submits the confirmation code from the form. */
  function onSubmit(e: SyntheticEvent) {
    e.preventDefault();
    void confirm(code);
  }

  /**
   * Confirms `value` and goes straight to sign-in on success. Also called automatically as
   * soon as a full 6-digit code is typed or pasted, so no extra click is needed.
   */
  async function confirm(value: string) {
    if (busy) return;
    const errs: typeof fe = {};
    if (!looksLikeEmail(email.trim())) errs.email = "Enter the email address you registered with.";
    if (!isSixDigitCode(value.trim())) errs.code = "Enter the 6-digit code from the email.";
    setFe(errs);
    if (Object.keys(errs).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      await auth.service.confirmSignUp(email.trim(), value.trim());
      auth.setPendingEmail(null);
      void navigate("/login?confirmed=1", { replace: true });
    } catch (err) {
      setError(err instanceof AuthError ? err.message : new AuthError("unknown").message);
    } finally {
      setBusy(false);
    }
  }

  /** Requests a new code (same response whether or not the account exists). */
  async function onResend() {
    if (!looksLikeEmail(email.trim())) {
      setFe({ email: "Enter the email address you registered with." });
      return;
    }
    setError(null);
    try {
      await auth.service.resendSignUpCode(email.trim());
      setInfo("If that address has an unconfirmed account, a new code is on its way.");
    } catch (err) {
      setError(err instanceof AuthError ? err.message : new AuthError("unknown").message);
    }
  }

  return (
    <div className="card auth-card stack">
      <PageTitle title="Confirm your email">Confirm your email</PageTitle>
      <p className="muted">
        We sent a 6-digit code to your email address. It can take a minute to arrive.
      </p>
      {error ? (
        <Callout tone="critical" role="alert">
          <p>{error}</p>
        </Callout>
      ) : null}
      {info ? (
        <Callout tone="info" role="status">
          <p>{info}</p>
        </Callout>
      ) : null}
      <form className="form" onSubmit={onSubmit} noValidate>
        <Field
          label="Email"
          type="email"
          name="email"
          autoComplete="username"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
          }}
          error={fe.email ?? null}
          required
        />
        <Field
          label="Confirmation code"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
            // Auto-submit once all 6 digits are in (typed or pasted).
            if (isSixDigitCode(e.target.value.trim()) && looksLikeEmail(email.trim())) {
              void confirm(e.target.value);
            }
          }}
          error={fe.code ?? null}
          required
        />
        <button type="submit" className="button" disabled={busy}>
          {busy ? "Confirming…" : "Confirm email"}
        </button>
        <div className="row">
          <button type="button" className="link-button" onClick={() => void onResend()}>
            Send a new code
          </button>
          <Link to="/login">Back to sign in</Link>
        </div>
      </form>
    </div>
  );
}
