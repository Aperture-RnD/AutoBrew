/** Human wording for commands and rejection reasons. */
import type { OutputCap, RedactedCommandParams, RejectReason } from "@autobrew/shared";
import type { NodeSettingsDto } from "../api/endpoints";
import { outputName } from "../domain/nodeView";

/**
 * Short label for a command, e.g. `Turn Indicator LED 1 on`. Takes the REDACTED form
 * (what the API returns), so it can never print a pairing passkey.
 */
export function describeCommand(
  cmd: RedactedCommandParams,
  outputs: readonly OutputCap[],
  settings: Pick<NodeSettingsDto, "outputLabels"> | null,
): string {
  const outName = (id: number) => {
    const kind = outputs.find((o) => o.id === id)?.kind;
    return kind ? outputName(settings, id, kind) : `output ${id + 1}`;
  };
  switch (cmd.type) {
    case "setMode":
      return cmd.mode === "auto" ? "Switch to automatic mode" : "Switch to manual mode";
    case "setOutput":
      return `Turn ${outName(cmd.output)} ${cmd.state}`;
    case "setRule":
      return `Update the alert rule for ${outName(cmd.rule.output)}`;
    case "setReportInterval":
      return `Report every ${cmd.intervalS} s`;
    case "identify":
      return "Blink the node's status light";
    case "requestState":
      return "Ask the node for its current state";
    case "startPairing":
      return `Open a ${cmd.windowS}-second pairing window`;
  }
}

/** Why a command was rejected, in plain language. */
export const REJECT_TEXT: Record<RejectReason, string> = {
  invalid: "The command was malformed, so it was refused.",
  unsupported: "This node doesn't support that command or output.",
  out_of_range: "A value was outside what the node accepts.",
  replay:
    "The node had already processed a newer command (possible duplicate), so it ignored this one.",
  expired: "The command expired before it reached the node.",
  wrong_mode:
    "The node is in automatic mode. Switch to manual mode first to set indicators yourself.",
  wrong_target: "The command was addressed to a different node, so it was refused.",
  busy: "The node was busy. Try again in a moment.",
  node_unreachable:
    "The gateway couldn't reach the node. Check that it's powered and within range.",
  internal: "The device hit an internal error.",
  pairing_failed:
    "Pairing didn't complete. Check the node is powered on near the gateway and that the passkey matches its label.",
};
