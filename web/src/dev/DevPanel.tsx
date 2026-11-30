/**
 * DEV-ONLY tools panel (never in production builds: loaded via a dynamic import guarded by
 * `__AUTOBREW_DEV_TOOLS__`). Switches simulator scenarios live, jumps along the scenario
 * timeline, injects API faults, and stands in for the email inbox and authenticator app of
 * the mock identity provider. Every value shown here is fake and generated at runtime.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { formatRelative } from "../domain/format";
import { mockAuth } from "../mocks/auth/mockAuth";
import { API_FAULTS, mockControl, scenarioOptions, type ApiFault } from "../mocks/control";
import { useNow } from "../lib/useNow";

/** Human duration like `6 h 05 min`. */
function formatElapsed(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / 60_000));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  return `${d > 0 ? `${d} d ` : ""}${h} h ${String(m).padStart(2, "0")} min`;
}

const JUMPS = [
  { label: "+5 min", ms: 5 * 60_000 },
  { label: "+15 min", ms: 15 * 60_000 },
  { label: "+1 h", ms: 3_600_000 },
];

export default function DevPanel() {
  const id = useId();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const auth = useAuth();
  useNow(5_000);
  useSyncExternalStore(
    (fn) => mockControl.subscribe(fn),
    () => mockControl.version,
  );
  // Re-render when the mock inbox or authenticator code changes.
  useSyncExternalStore(
    (fn) => mockAuth.subscribe(fn),
    () => `${String(mockAuth.inbox().length)}:${mockAuth.currentTotpCode() ?? ""}`,
  );

  // Any simulator change refreshes every query so the UI shows the new device reality.
  useEffect(() => mockControl.subscribe(() => void qc.invalidateQueries()), [qc]);

  const scenario = scenarioOptions.find((s) => s.name === mockControl.scenario);
  const inbox = mockAuth.inbox().slice(0, 3);
  const totp = mockAuth.currentTotpCode();

  return (
    <aside aria-label="Developer tools">
      <details className="dev-panel" data-testid="dev-panel">
        <summary>Dev tools (simulated data)</summary>
        <div className="dev-panel__body">
          <section>
            <h3>Scenario</h3>
            <label htmlFor={`${id}-sc`} className="visually-hidden">
              Simulator scenario
            </label>
            <select
              id={`${id}-sc`}
              value={mockControl.scenario}
              onChange={(e) => {
                mockControl.select(e.target.value);
              }}
            >
              {scenarioOptions.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.title}
                </option>
              ))}
            </select>
            {scenario ? <p className="small muted">{scenario.description}</p> : null}
            <p className="small" aria-live="polite">
              Time into scenario: <strong>{formatElapsed(mockControl.elapsedMs())}</strong>
            </p>
            <div className="row">
              {JUMPS.map((j) => (
                <button
                  key={j.label}
                  type="button"
                  className="button button--secondary button--small"
                  onClick={() => {
                    mockControl.advance(j.ms);
                  }}
                >
                  {j.label}
                </button>
              ))}
              <button
                type="button"
                className="button button--secondary button--small"
                onClick={() => {
                  mockControl.select(mockControl.scenario, 0);
                }}
              >
                Restart now
              </button>
            </div>
          </section>

          <section>
            <label htmlFor={`${id}-fault`}>
              <strong>API fault</strong>
            </label>
            <select
              id={`${id}-fault`}
              value={mockControl.apiFault}
              onChange={(e) => {
                mockControl.setApiFault(e.target.value as ApiFault);
              }}
            >
              {API_FAULTS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </section>

          <section>
            <h3>Session</h3>
            <div className="row">
              {auth.status !== "signedIn" ? (
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => {
                    mockAuth.devSignInAsDemo();
                    void auth.refresh().then(() => navigate("/dashboard"));
                  }}
                >
                  Sign in as demo brewer
                </button>
              ) : (
                <button
                  type="button"
                  className="button button--secondary button--small"
                  onClick={() => {
                    mockAuth.devExpireSessions();
                    void qc.invalidateQueries();
                  }}
                >
                  Expire session
                </button>
              )}
            </div>
          </section>

          <section>
            <h3>Mock inbox</h3>
            {inbox.length === 0 ? (
              <p className="small muted">No messages.</p>
            ) : (
              <ul className="small">
                {inbox.map((m) => (
                  <li key={`${m.to}-${m.atMs}`}>
                    {m.to}: code <code data-testid="mock-confirmation-code">{m.code}</code> (
                    {formatRelative(new Date(m.atMs).toISOString())})
                  </li>
                ))}
              </ul>
            )}
            {totp ? (
              <p className="small">
                Authenticator code: <code data-testid="mock-totp-code">{totp}</code>
              </p>
            ) : null}
          </section>

          <details>
            <summary>Simulated node labels (fake)</summary>
            <ul className="small">
              {mockControl.labels().map((l) => (
                <li key={l.nodeId}>
                  {l.displayName}: <code>{l.nodeId}</code>, claim <code>{l.claimCode}</code>,
                  passkey <code>{l.passkey}</code>
                </li>
              ))}
            </ul>
          </details>
        </div>
      </details>
    </aside>
  );
}
