/**
 * Mode switch (automatic/manual), manual indicator overrides, and "identify".
 *
 * DEVICE CONTROL UX (requirement §9, CLAUDE.md §1.3):
 *  - Every control shows the DEVICE-REPORTED state (`control` from the API). Pressing a
 *    button sends a command; the pressed state does NOT change until the node confirms
 *    (ack) and the API reports it. No optimistic updates.
 *  - One command at a time per node: controls are disabled while one is in flight, so the
 *    user can't queue contradictory commands they can't see the outcome of.
 *  - Manual overrides are only offered in manual mode, mirroring the node, which rejects
 *    `setOutput` in automatic mode (`wrong_mode`).
 *  - Indicators only: AutoBrew never drives heaters, coolers or pumps (ADR-0007).
 */
import type { Capabilities, CommandParams, Mode, Output } from "@autobrew/shared";
import type { NodeSettingsDto } from "../../api/endpoints";
import { CommandStatusView } from "../../commands/CommandStatusView";
import { isBusy, type CommandRun } from "../../commands/useCommandRunner";
import { outputName } from "../../domain/nodeView";

interface Props {
  nodeName: string;
  caps: Capabilities | null;
  /** Device-reported control state (null until the node reports). */
  control: { mode: Mode; outputs: readonly Output[] } | null;
  settings: NodeSettingsDto;
  /** False when the node is offline: commands are still allowed but will likely time out. */
  online: boolean;
  run: CommandRun;
  send: (cmd: CommandParams) => void;
  reset: () => void;
}

export function ControlPanel({
  nodeName,
  caps,
  control,
  settings,
  online,
  run,
  send,
  reset,
}: Props) {
  const busy = isBusy(run);
  const mode = control?.mode ?? null;
  const outputs = caps?.outputs ?? [];

  /** Re-sends the last command (retry after timeout/reject/error). */
  const retry = () => {
    // Pairing can't be retried from here: its passkey is deliberately not kept.
    if (run.phase !== "idle" && run.command.type !== "startPairing") send(run.command);
  };

  return (
    <section className="card stack" aria-labelledby="control-title">
      <div>
        <h2 id="control-title">Control</h2>
        <p className="muted small">
          In <strong>automatic</strong> mode the node switches its indicators from your alert rules.
          In <strong>manual</strong> mode you set them yourself. Changes take effect only after{" "}
          {nodeName} confirms them.
        </p>
      </div>

      {!online ? (
        <p className="callout callout--warning small">
          This node isn't reporting right now. Commands will likely time out until it reconnects.
        </p>
      ) : null}

      {control === null ? (
        <p className="muted">This node hasn't reported its control state yet.</p>
      ) : (
        <>
          <div className="field">
            <span id="mode-label" className="field-label">
              <strong>Mode</strong> <span className="muted small">(reported by the node)</span>
            </span>
            <div className="segmented" role="group" aria-labelledby="mode-label">
              <button
                type="button"
                aria-pressed={mode === "auto"}
                disabled={busy || mode === "auto"}
                onClick={() => {
                  send({ type: "setMode", mode: "auto" });
                }}
              >
                Automatic
              </button>
              <button
                type="button"
                aria-pressed={mode === "manual"}
                disabled={busy || mode === "manual"}
                onClick={() => {
                  send({ type: "setMode", mode: "manual" });
                }}
              >
                Manual
              </button>
            </div>
          </div>

          {outputs.length > 0 ? (
            <div>
              <h3>Indicators</h3>
              {mode === "auto" ? (
                <p className="muted small">
                  Switch to manual mode to turn indicators on or off yourself.
                </p>
              ) : null}
              <ul className="output-controls">
                {outputs.map((cap) => {
                  const reported = control.outputs.find((o) => o.id === cap.id);
                  const name = outputName(settings, cap.id, cap.kind);
                  const state = reported?.state ?? null;
                  return (
                    <li key={cap.id}>
                      <span>
                        {name}:{" "}
                        <strong>
                          {state === null ? "Unknown" : state === "on" ? "On" : "Off"}
                        </strong>
                      </span>
                      {mode === "manual" ? (
                        <div className="segmented" role="group" aria-label={`Set ${name}`}>
                          <button
                            type="button"
                            aria-pressed={state === "on"}
                            disabled={busy || state === "on"}
                            onClick={() => {
                              send({ type: "setOutput", output: cap.id, state: "on" });
                            }}
                          >
                            On
                          </button>
                          <button
                            type="button"
                            aria-pressed={state === "off"}
                            disabled={busy || state === "off"}
                            onClick={() => {
                              send({ type: "setOutput", output: cap.id, state: "off" });
                            }}
                          >
                            Off
                          </button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </>
      )}

      <div className="row">
        <button
          type="button"
          className="button button--secondary button--small"
          disabled={busy}
          onClick={() => {
            send({ type: "identify", durationS: 10 });
          }}
        >
          Blink status light
        </button>
        <span className="small muted">Helps you find this node in the brewery.</span>
      </div>

      <CommandStatusView
        run={run}
        outputs={outputs}
        settings={settings}
        onRetry={retry}
        onDismiss={reset}
      />
    </section>
  );
}
