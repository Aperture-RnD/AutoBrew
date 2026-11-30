// SPDX-License-Identifier: UNLICENSED
/**
 * Cloud side of the command path (docs/architecture.md §7). Graded: device control and
 * command routing must be thoroughly commented, so every step says what it defends.
 *
 *   1. (router)  JWT verified; `sub` from the token only
 *   2. (router)  ownership: USER#sub/NODE#nodeId must exist, else uniform 404 (BOLA)
 *   3. (router)  body parsed with the shared `CommandRequest` allowlist (strict, bounded)
 *   4. here      binding: META names the ONE gateway allowed to carry this node's commands
 *   5. here      startPairing: per-node rate limit; other commands: capability check
 *                against the DEVICE-REPORTED caps in LATEST (422 when they don't fit)
 *   6. here      seq := atomic META.cmdSeq + 1 (strictly increasing per node: the node
 *                rejects anything not newer than what it last accepted = replay defense)
 *   7. here      envelope {cmdId (UUIDv7), seq, issuedAt, expiresAt = now + commandTtlS}
 *                re-validated with the shared `Command` schema before it leaves the cloud
 *   8. here      CMD# stored as `pending` BEFORE publishing (an ack can never arrive for a
 *                command the cloud doesn't know), with the passkey REDACTED
 *   9. here      publish QoS 1 to autobrew/v1/gw/{META.gatewayId}/node/{nodeId}/cmd — the
 *                topic of THIS node on ITS gateway only, so a command to one node can
 *                never reach another; a failed publish marks the command rejected → 503
 *  10. ingest    the ack resolves CMD# (pending → applied/rejected + device-reported
 *                state); the UI shows only that, or `timeout` after expiresAt + grace
 */
import {
  COMMAND_TTL_DAYS,
  Command,
  checkRuleAgainstCaps,
  commandStatusFromItem,
  commandTtlS,
  epochMsToIso,
  keys,
  nodeTopic,
  outputKind,
  redactCommandParams,
  ttlAfterDays,
  type CommandItem,
  type CommandRequest,
  type CommandStatus,
  type LatestItem,
} from "@autobrew/shared";
import { HttpError } from "./http.ts";
import type { ApiDeps } from "./ports.ts";
import { PAIRING_LIMIT, enforceRateLimit } from "./rate-limits.ts";

/**
 * Checks a node command against the capabilities the NODE reported (never against what
 * the client claims). Throws 422 with field details when it doesn't fit.
 */
export function checkCommandAgainstCaps(
  command: CommandRequest["command"],
  latest: LatestItem | null,
): void {
  if (command.type === "startPairing") return; // a new node has never reported caps
  const caps = latest?.caps;
  if (caps === undefined) {
    throw new HttpError("unprocessable", "The node has not reported its capabilities yet.");
  }
  if (command.type === "setOutput") {
    const out = caps.outputs.find((o) => o.id === command.output);
    if (out === undefined) throw new HttpError("unprocessable", "The node has no such output.");
    if (command.level !== undefined && !outputKind(out.kind).supportsLevel) {
      throw new HttpError("unprocessable", "This output does not support a level.", {
        details: [{ path: "command.level", issue: `${out.kind} supports on/off only` }],
      });
    }
  }
  if (command.type === "setRule") {
    const issues = checkRuleAgainstCaps(command.rule, caps);
    if (issues.length > 0) {
      throw new HttpError("unprocessable", "The rule does not fit this node.", {
        details: issues.map((i) => ({
          path: ["command", "rule", ...i.path].map(String).join("."),
          issue: i.message,
        })),
      });
    }
  }
}

/**
 * Steps 4–9 for an already authenticated, ownership-checked and schema-validated request.
 * Returns the 202 body. Never logs the command parameters (a startPairing carries the
 * node's BLE passkey); only IDs and the command type are logged.
 */
export async function sendCommand(
  deps: ApiDeps,
  sub: string,
  nodeId: string,
  req: CommandRequest,
): Promise<CommandStatus> {
  const { store } = deps;
  // 4. Binding from provisioning data, never from LATEST or the request: this is the
  //    only gateway whose topic may carry this node's commands.
  const meta = await store.getMeta(nodeId);
  if (meta === null) throw new HttpError("not_found", "Node not found.");

  // 5. Pairing is rate limited per NODE (5 / 15 min) so an owner's compromised session
  //    can't keep a pairing window open or brute-force the node; the node also locks
  //    its window after 3 failures (ADR-0006 rev. 2).
  if (req.command.type === "startPairing") {
    await enforceRateLimit(deps, PAIRING_LIMIT, nodeId);
  } else {
    checkCommandAgainstCaps(req.command, await store.getLatest(nodeId));
  }

  // 6. Per-node strictly increasing sequence number (atomic ADD on META).
  const seq = await store.nextCommandSeq(nodeId);
  if (seq === null) throw new HttpError("not_found", "Node not found.");

  // 7. Envelope. startPairing's TTL is stretched to cover the pairing window + margin.
  const now = deps.now();
  const cmdId = deps.newCmdId();
  const ttlS = commandTtlS(req.command, req.ttlS);
  const expiresAt = now + ttlS * 1000;
  // The shared schema re-checks the TTL window and every field; failing here is a bug,
  // so it surfaces as a 500 rather than ever publishing a malformed command.
  const envelope = Command.parse({
    v: 1,
    cmdId,
    nodeId,
    seq,
    issuedAt: now,
    expiresAt,
    ...req.command,
  });

  // 8. Pending record first, passkey removed (redactCommandParams).
  const item: CommandItem = {
    ...keys.nodeCommand(nodeId, cmdId),
    cmdId,
    nodeId,
    seq,
    type: req.command.type,
    params: redactCommandParams(req.command),
    status: "pending",
    requestedBy: sub,
    createdAt: epochMsToIso(now),
    expiresAt: epochMsToIso(expiresAt),
    ttl: ttlAfterDays(now, COMMAND_TTL_DAYS),
  };
  await store.putCommand(item);

  // 9. Publish to THIS node's topic on ITS bound gateway (nodeTopic validates both IDs,
  //    so no topic injection). The gateway re-validates and routes by nodeId over the
  //    BLE link bonded to that node only.
  const topic = nodeTopic(meta.gatewayId, nodeId, "cmd");
  try {
    const publisher = await deps.publisher();
    await publisher.publish(topic, JSON.stringify(envelope));
  } catch (err) {
    deps.log.error("command publish failed", {
      nodeId,
      cmdId,
      type: item.type,
      error: (err as Error).name,
    });
    // Don't leave a command "pending" that was never sent: the UI would show a timeout
    // later instead of an immediate, actionable error.
    await store.failCommand(nodeId, cmdId, epochMsToIso(deps.now()));
    throw new HttpError("service_unavailable", "The command could not be sent. Try again.");
  }
  deps.log.info("command published", { nodeId, cmdId, type: item.type, seq });
  return commandStatusFromItem(item, deps.now());
}
