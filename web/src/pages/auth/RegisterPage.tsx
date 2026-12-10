/**
 * Registration: email + password, then the confirmation-code step on /register/confirm.
 * The password is checked client-side against the same rules as the deployed Cognito pool
 * (`passwordProblem`), so users see the rule up front; the identity provider still enforces
 * its own policy and a rejection is shown as a mapped, safe message.
 */
import { useState } from "react";
import type { SyntheticEvent } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../../auth/AuthContext";
import { AuthError, PASSWORD_RULES_HINT, looksLikeEmail, passwordProblem } from "../../auth/types";
import { Callout, Field, PageTitle } from "../../components/ui";

export function RegisterPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fe, setFe] = useState<{ email?: string; password?: string; confirm?: string }>({});

  /** Validates and submits the registration form. */
  async function onSubmit(e: SyntheticEvent) {
    e.preventDefault();
    const errs: typeof fe = {};
    const addr = email.trim();
    if (!looksLikeEmail(addr)) errs.email = "Enter a valid email address.";
    const problem = passwordProblem(password);
    if (problem !== null) errs.password = problem;
    if (confirm !== password) errs.confirm = "The passwords don't match.";
    setFe(errs);
    if (Object.keys(errs).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await auth.service.signUp(addr, password);
      setPassword("");
      setConfirm("");
      if (result.kind === "confirmRequired") {
        auth.setPendingEmail(addr);
        void navigate("/register/confirm");
      } else {
        void navigate("/login");
      }
    } catch (err) {
      setError(err instanceof AuthError ? err.message : new AuthError("unknown").message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card auth-card stack">
      <PageTitle title="Create account">Create your AutoBrew account</PageTitle>
      <p className="muted">
        You'll get a confirmation code by email. After that you can add your AutoBrew nodes.
      </p>
      <p className="small">
        <strong>Please use a Gmail address</strong>, or sign in with the test account listed in our
        README. University email systems often hold our confirmation emails, so the code may never
        arrive.
      </p>
      {error ? (
        <Callout tone="critical" role="alert">
          <p>{error}</p>
        </Callout>
      ) : null}
      <form className="form" onSubmit={(e) => void onSubmit(e)} noValidate>
        <Field
          label="Email"
          type="email"
          name="email"
          autoComplete="email"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
          }}
          error={fe.email ?? null}
          required
        />
        <Field
          label="Password"
          type="password"
          name="new-password"
          autoComplete="new-password"
          hint={PASSWORD_RULES_HINT}
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
          }}
          error={fe.password ?? null}
          required
        />
        <Field
          label="Confirm password"
          type="password"
          name="confirm-password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => {
            setConfirm(e.target.value);
          }}
          error={fe.confirm ?? null}
          required
        />
        <button type="submit" className="button" disabled={busy}>
          {busy ? "Creating account…" : "Create account"}
        </button>
        <p className="muted">
          Already have an account? <Link to="/login">Sign in</Link>
        </p>
      </form>
    </div>
  );
}
