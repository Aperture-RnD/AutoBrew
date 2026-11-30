/**
 * Account: identity, two-factor authentication (TOTP, only when `features.mfa` is on -
 * ADR-0009), display preferences, sign out.
 */
import { useEffect, useState } from "react";
import type { SyntheticEvent } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { AuthError, isSixDigitCode, type TotpSetup } from "../auth/types";
import { Callout, Field, PageTitle } from "../components/ui";
import { useFeatures } from "../config/features";
import { setTemperatureUnit, useTemperatureUnit } from "../lib/prefs";

export function AccountPage() {
  const { user, signOut } = useAuth();
  const { mfa } = useFeatures();
  const navigate = useNavigate();
  const unit = useTemperatureUnit();

  return (
    <div className="stack">
      <PageTitle title="Account">Account</PageTitle>
      <section className="card stack" aria-labelledby="acct-id">
        <h2 id="acct-id">Signed in as</h2>
        <p className="mono">{user?.email}</p>
        <div>
          <button
            type="button"
            className="button button--secondary"
            onClick={() => {
              void signOut().then(() => navigate("/login", { replace: true }));
            }}
          >
            Sign out
          </button>
        </div>
      </section>

      {/* Off (ADR-0009): the pool has MFA OFF, so the TOTP UI and its API calls are absent. */}
      {mfa ? <TwoFactorSection /> : null}

      <section className="card stack" aria-labelledby="acct-prefs">
        <h2 id="acct-prefs">Display</h2>
        <fieldset>
          <legend>Temperature unit</legend>
          <div className="radio-row">
            <label>
              <input
                type="radio"
                name="temp-unit"
                checked={unit === "C"}
                onChange={() => {
                  setTemperatureUnit("C");
                }}
              />
              Celsius (°C)
            </label>
            <label>
              <input
                type="radio"
                name="temp-unit"
                checked={unit === "F"}
                onChange={() => {
                  setTemperatureUnit("F");
                }}
              />
              Fahrenheit (°F)
            </label>
          </div>
        </fieldset>
        <p className="small muted">Saved in this browser only.</p>
      </section>
    </div>
  );
}

/** TOTP enrolment / status (rendered only when `features.mfa` is on). */
function TwoFactorSection() {
  const { service } = useAuth();
  const [mfa, setMfa] = useState<boolean | null>(null);
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    service
      .isTotpEnabled()
      .then((v) => {
        if (live) setMfa(v);
      })
      .catch(() => {
        if (live) setMfa(null);
      });
    return () => {
      live = false;
    };
  }, [service]);

  const fail = (err: unknown) => {
    setError(err instanceof AuthError ? err.message : new AuthError("unknown").message);
  };

  async function onVerify(e: SyntheticEvent) {
    e.preventDefault();
    if (!isSixDigitCode(code.trim())) {
      setError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    try {
      await service.verifyTotpSetup(code.trim());
      setSetup(null);
      setCode("");
      setMfa(true);
      setError(null);
      setInfo(
        "Two-factor authentication is on. You'll need a code from your app each time you sign in.",
      );
    } catch (err) {
      fail(err);
    }
  }

  return (
    <section className="card stack" aria-labelledby="acct-mfa">
      <h2 id="acct-mfa">Two-factor authentication</h2>
      {error ? (
        <Callout tone="critical" role="alert">
          <p>{error}</p>
        </Callout>
      ) : null}
      {info ? (
        <Callout tone="ok" role="status">
          <p>{info}</p>
        </Callout>
      ) : null}
      {mfa === null ? (
        <p className="muted">Checking…</p>
      ) : mfa ? (
        <>
          <p>
            <span className="badge badge--online">On</span> Sign-in requires a code from your
            authenticator app.
          </p>
          <div>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => {
                service
                  .disableTotp()
                  .then(() => {
                    setMfa(false);
                    setInfo("Two-factor authentication is off.");
                  })
                  .catch(fail);
              }}
            >
              Turn off two-factor authentication
            </button>
          </div>
        </>
      ) : setup ? (
        <form className="form" onSubmit={(e) => void onVerify(e)} noValidate>
          <p>
            In your authenticator app, add an account using this setup key, then enter the 6-digit
            code it shows.
          </p>
          <p>
            Setup key: <code>{setup.sharedSecret}</code>
          </p>
          <Field
            label="Code from your app"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
            }}
          />
          <div className="row">
            <button type="submit" className="button">
              Turn on
            </button>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => {
                setSetup(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <p>
            Protect your account with a code from an authenticator app in addition to your password.
          </p>
          <div>
            <button
              type="button"
              className="button"
              onClick={() => {
                setError(null);
                setInfo(null);
                service.beginTotpSetup().then(setSetup).catch(fail);
              }}
            >
              Set up two-factor authentication
            </button>
          </div>
        </>
      )}
    </section>
  );
}
