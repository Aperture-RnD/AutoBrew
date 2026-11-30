/**
 * Live region describing the current command: pending, the device-reported result, a
 * rejection reason, or a timeout. Screen readers hear each change (role=status / alert).
 */
import type { OutputCap } from "@autobrew/shared";
import type { NodeSettingsDto } from "../api/endpoints";
import { ApiClientError } from "../api/client";
import { describeError } from "../api/describeError";
import { formatDateTime } from "../domain/format";
import { outputName } from "../domain/nodeView";
import { useNow } from "../lib/useNow";
import { REJECT_TEXT, describeCommand } from "./describe";
import type { CommandRun } from "./useCommandRunner";

interface Props {
  run: CommandRun;
  outputs: readonly OutputCap[];
  settings: Pick<NodeSettingsDto, "outputLabels"> | null;
  onRetry: () => void;
  onDismiss: () => void;
}

/** Renders the status of the in-flight/last command. */
export function CommandStatusView({ run, outputs, settings, onRetry, onDismiss }: Props) {
  const now = useNow(1000);
  if (run.phase === "idle")
    return <div className="command-status" role="status" aria-live="polite" />;

  const label = describeCommand(run.command, outputs, settings);

  /** One-line summary of a device-reported control state. */
  const reported = (
    s: NonNullable<Extract<CommandRun, { phase: "applied" }>["status"]["reportedState"]>,
  ) =>
    [
      `mode ${s.mode === "auto" ? "automatic" : "manual"}`,
      ...s.outputs.map((o) => `${outputName(settings, o.id, o.kind)} ${o.state}`),
    ].join(", ");

  switch (run.phase) {
    case "sending":
      return (
        <div className="command-status callout callout--info" role="status" aria-live="polite">
          <p className="row">
            <span className="spinner" aria-hidden="true" />
            Sending “{label}”…
          </p>
        </div>
      );
    case "pending": {
      const left = Math.max(0, Math.ceil((Date.parse(run.status.expiresAt) - now) / 1000));
      return (
        <div className="command-status callout callout--info" role="status" aria-live="polite">
          <p className="callout__title row">
            <span className="spinner" aria-hidden="true" />
            Waiting for the node to confirm “{label}”
          </p>
          <p>
            Nothing has changed until the node confirms.{" "}
            {left > 0 ? `Expires in ${left} s.` : "Expired; waiting for a final status."}
          </p>
          {run.pollTrouble ? (
            <p className="small">Having trouble checking the status; still trying.</p>
          ) : null}
        </div>
      );
    }
    case "applied":
      return (
        <div className="command-status callout callout--ok" role="status" aria-live="polite">
          <p className="callout__title">Confirmed by the node: “{label}”</p>
          {run.status.reportedState ? (
            <p>The node now reports {reported(run.status.reportedState)}.</p>
          ) : null}
          {run.status.ackedAt ? (
            <p className="small muted">Confirmed {formatDateTime(run.status.ackedAt)}</p>
          ) : null}
          <button type="button" className="link-button small" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      );
    case "rejected":
      return (
        <div className="command-status callout callout--warning" role="alert">
          <p className="callout__title">
            {run.status.origin === "gateway" ? "Not delivered" : "Rejected by the node"}: “{label}”
          </p>
          <p>{run.status.reason ? REJECT_TEXT[run.status.reason] : "No reason was given."}</p>
          {run.status.reportedState ? (
            <p>The node reports it is unchanged: {reported(run.status.reportedState)}.</p>
          ) : (
            <p>The node's state shown on this page is its last report.</p>
          )}
          <div className="row">
            <button
              type="button"
              className="button button--secondary button--small"
              onClick={onRetry}
            >
              Try again
            </button>
            <button type="button" className="link-button small" onClick={onDismiss}>
              Dismiss
            </button>
          </div>
        </div>
      );
    case "timeout":
      return (
        <div className="command-status callout callout--critical" role="alert">
          <p className="callout__title">No confirmation from the node: “{label}”</p>
          <p>
            The node didn't confirm before the command expired, so we can't tell whether it was
            applied. The state shown on this page is the node's last report. Check that the node and
            gateway are online, then try again.
          </p>
          <div className="row">
            <button
              type="button"
              className="button button--secondary button--small"
              onClick={onRetry}
            >
              Retry
            </button>
            <button type="button" className="link-button small" onClick={onDismiss}>
              Dismiss
            </button>
          </div>
        </div>
      );
    case "error": {
      const f = describeError(run.error);
      // A 4xx means the API refused it; otherwise we can't know whether it went out.
      const refused =
        run.error instanceof ApiClientError &&
        run.error.failure.kind === "http" &&
        run.error.failure.status < 500;
      return (
        <div className="command-status callout callout--critical" role="alert">
          <p className="callout__title">
            Couldn't send “{label}”: {f.title}
          </p>
          <p>
            {f.message}{" "}
            {refused
              ? "Nothing was sent to the node."
              : "We can't confirm whether it reached the node; the state shown is the node's last report."}
          </p>
          <div className="row">
            {f.retryable ? (
              <button
                type="button"
                className="button button--secondary button--small"
                onClick={onRetry}
              >
                Retry
              </button>
            ) : null}
            <button type="button" className="link-button small" onClick={onDismiss}>
              Dismiss
            </button>
          </div>
        </div>
      );
    }
  }
}
