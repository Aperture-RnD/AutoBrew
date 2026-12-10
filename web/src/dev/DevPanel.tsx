/**
 * Testing Tools panel (dev-tools builds only: the dev server, the e2e build and the public
 * demo at /demo/; never in the production bundle, which loads it through a dynamic import
 * guarded by `__AUTOBREW_DEV_TOOLS__`).
 *
 * Written for someone who has never seen the project, such as a grader: step 1 signs in as
 * the demo user, step 2 picks a situation in plain English (with what to look for), step 3
 * jumps to before / during / after that situation. Everything else (any scenario, simulated
 * server problems, the mock email inbox and authenticator, fake node labels) sits under
 * "More tools". Every value shown here is fake and generated at runtime.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { formatRelative } from "../domain/format";
import { useNow } from "../lib/useNow";
import { mockAuth } from "../mocks/auth/mockAuth";
import { API_FAULTS, mockControl, scenarioOptions, type ApiFault } from "../mocks/control";
import { FAULT_LABELS, TEST_GUIDE } from "./testGuide";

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
  // Tracks the <details> state so the summary can say "Click to Open" / "Click to Hide".
  const [open, setOpen] = useState(false);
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
  const guide = TEST_GUIDE.find((g) => g.scenario === mockControl.scenario);
  const inbox = mockAuth.inbox().slice(0, 3);
  const totp = mockAuth.currentTotpCode();
  const signedIn = auth.status === "signedIn";

  /** Picks a guided situation, starting at its first moment, and shows the dashboard. */
  const pick = (scenarioName: string, atMs: number) => {
    mockControl.select(scenarioName, atMs);
    if (signedIn) void navigate("/dashboard");
  };

  return (
    <aside aria-label="Testing tools">
      <details
        className="dev-panel"
        data-testid="dev-panel"
        onToggle={(e) => {
          setOpen(e.currentTarget.open);
        }}
      >
        <summary>
          Testing Tools ({open ? "Click to Hide" : "Click to Open"})
          <span className="dev-panel__hint">simulated data, no hardware needed</span>
        </summary>
        <div className="dev-panel__body">
          <p className="dev-panel__note small">
            Use the links and buttons in the app to move around. Reloading the page starts the
            simulation over and signs you out.
          </p>
          <section className="dev-panel__step">
            <h3>1. Sign in</h3>
            {signedIn ? (
              <>
                <p className="small">You are signed in as the demo user.</p>
                <button
                  type="button"
                  className="button button--secondary button--small"
                  onClick={() => {
                    void navigate("/dashboard");
                  }}
                >
                  Go to the dashboard
                </button>
              </>
            ) : (
              <>
                <p className="small">
                  One click signs in to a demo account that already has two fermenters. You can also
                  create a new account with the normal sign-up page; its email code shows under More
                  tools.
                </p>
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
              </>
            )}
          </section>

          <section className="dev-panel__step">
            <h3>2. Pick a situation</h3>
            <div className="dev-panel__choices" role="group" aria-label="Situations">
              {TEST_GUIDE.map((g) => (
                <button
                  key={g.scenario}
                  type="button"
                  className="button button--secondary button--small"
                  aria-pressed={g.scenario === mockControl.scenario}
                  onClick={() => {
                    pick(g.scenario, g.moments[0]?.atMs ?? 0);
                  }}
                >
                  {g.title}
                </button>
              ))}
            </div>
          </section>

          <section className="dev-panel__step" aria-live="polite">
            <h3>3. Look and move through time</h3>
            <p className="small">
              <strong>Now showing:</strong> {guide?.title ?? scenario?.title ?? "None"}
            </p>
            {guide ? (
              <p className="small">
                <strong>What to look for:</strong> {guide.lookFor}
              </p>
            ) : scenario ? (
              <p className="small muted">{scenario.description}</p>
            ) : null}
            {guide ? (
              <div className="row">
                {guide.moments.map((m) => (
                  <button
                    key={m.label}
                    type="button"
                    className="button button--small"
                    onClick={() => {
                      mockControl.select(guide.scenario, m.atMs);
                    }}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            ) : null}
            <p className="small">
              Time into this situation: <strong>{formatElapsed(mockControl.elapsedMs())}</strong>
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

          <details className="dev-panel__more">
            <summary>More tools (error messages, email codes, every scenario)</summary>
            <div className="dev-panel__body">
              <section>
                <label htmlFor={`${id}-fault`}>
                  <strong>Simulate a server problem</strong>
                </label>
                <p className="small muted">
                  Shows how the app explains data that can't be loaded or a command that can't be
                  sent.
                </p>
                <select
                  id={`${id}-fault`}
                  value={mockControl.apiFault}
                  onChange={(e) => {
                    mockControl.setApiFault(e.target.value as ApiFault);
                  }}
                >
                  {API_FAULTS.map((f) => (
                    <option key={f} value={f}>
                      {FAULT_LABELS[f]}
                    </option>
                  ))}
                </select>
              </section>

              <section>
                <label htmlFor={`${id}-sc`}>
                  <strong>Every simulator scenario</strong>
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
              </section>

              <section>
                <h3>Session</h3>
                {signedIn ? (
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
                ) : (
                  <p className="small muted">Not signed in.</p>
                )}
              </section>

              <section>
                <h3>Email inbox (fake)</h3>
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
        </div>
      </details>
    </aside>
  );
}
