/**
 * UI-initiated BLE pairing (ADR-0006 rev.): nodes may have no button, so the owner opens a
 * pairing window on the gateway from here.
 *
 * Flow: enter the 6-digit passkey from the node's label → `startPairing` (gateway-executed
 * command) → tell the owner to power-cycle the node → show the GATEWAY's ack → once bonded,
 * the node's own reported state appears.
 *
 * The passkey is a label secret: it is typed into a masked field, sent once in the command
 * body, cleared from component state immediately, and never displayed or logged. The API
 * stores and returns only the redacted command.
 */
import { useId, useState } from "react";
import type { SyntheticEvent } from "react";
import { BlePasskey, PAIRING_WINDOW_DEFAULT_S, type OutputCap } from "@autobrew/shared";
import { CommandStatusView } from "../../commands/CommandStatusView";
import { isBusy, useCommandRunner } from "../../commands/useCommandRunner";
import { ConnectivityBadge } from "../ui";

interface Props {
  nodeId: string;
  nodeName: string;
  /** Device-reported connectivity, so the owner sees the node come online after bonding. */
  connectivity: "online" | "stale" | "offline" | "never";
  outputs: readonly OutputCap[];
}

export function PairingPanel({ nodeId, nodeName, connectivity, outputs }: Props) {
  const id = useId();
  const { run, send, reset } = useCommandRunner(nodeId);
  const [passkey, setPasskey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const busy = isBusy(run);

  /** Validates the passkey, sends startPairing, and clears the field. */
  function onSubmit(e: SyntheticEvent) {
    e.preventDefault();
    const parsed = BlePasskey.safeParse(passkey.trim());
    if (!parsed.success) {
      setError("Enter the 6-digit pairing passkey printed on the node's label.");
      return;
    }
    setError(null);
    setPasskey(""); // don't keep the label secret around
    void send({ type: "startPairing", passkey: parsed.data, windowS: PAIRING_WINDOW_DEFAULT_S });
  }

  return (
    <section className="card stack" aria-labelledby={`${id}-title`}>
      <div>
        <h2 id={`${id}-title`}>Pair with your gateway</h2>
        <p className="muted small">
          Pairing creates an encrypted Bluetooth link between {nodeName} and your gateway. Only
          needed for a new node or after a reset.
        </p>
      </div>
      <ol className="prose">
        <li>Enter the pairing passkey from the node's label and open the pairing window.</li>
        <li>
          Within {PAIRING_WINDOW_DEFAULT_S / 60} minutes, unplug the node and plug it back in (or
          press its button if it has one), next to the gateway.
        </li>
        <li>Wait for the gateway to confirm. The node's readings then appear here.</li>
      </ol>
      <form className="form" onSubmit={onSubmit} noValidate>
        <div className="field">
          <label htmlFor={`${id}-pk`}>Pairing passkey</label>
          <span className="hint" id={`${id}-pk-hint`}>
            6 digits, printed under the claim code. It is sent to your gateway only and never shown
            again.
          </span>
          <input
            id={`${id}-pk`}
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={6}
            value={passkey}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-pk-hint${error ? ` ${id}-pk-err` : ""}`}
            onChange={(e) => {
              setPasskey(e.target.value);
            }}
          />
          {error ? (
            <span className="field-error" id={`${id}-pk-err`}>
              {error}
            </span>
          ) : null}
        </div>
        <div>
          <button type="submit" className="button" disabled={busy}>
            Open pairing window
          </button>
        </div>
      </form>
      {run.phase === "pending" ? (
        <p className="callout callout--info" role="status">
          <strong>Now power-cycle {nodeName}</strong> (unplug it and plug it back in) near the
          gateway.
        </p>
      ) : null}
      <CommandStatusView
        run={run}
        outputs={outputs}
        settings={null}
        onRetry={() => {
          // The passkey was cleared on purpose; ask for it again rather than keeping it.
          reset();
        }}
        onDismiss={reset}
      />
      {run.phase === "applied" ? (
        <p className="row">
          Node status: <ConnectivityBadge connectivity={connectivity} />
          {connectivity === "never" ? (
            <span className="muted small">Waiting for its first report…</span>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}
