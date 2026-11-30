/**
 * Command lifecycle in the UI (CLAUDE.md §4.1, requirement §9 "show the device's reported
 * state rather than assuming the command was carried out").
 *
 *   idle → sending → pending ──ack──► applied   (show the DEVICE-REPORTED state from the ack)
 *                        │     └─ack─► rejected  (show the reason; device state unchanged)
 *                        └─expiry──► timeout   (clear error + retry; nothing assumed)
 *   sending ──API error──► error (couldn't send; nothing reached the device)
 *
 * Nothing here ever updates displayed device state optimistically: the node view keeps
 * rendering the last device-reported state from the API until an ack (or the next LATEST
 * poll) says otherwise.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  redactCommandParams,
  type CommandParams,
  type RedactedCommandParams,
} from "@autobrew/shared";
import { useApi } from "../api/ApiContext";
import type { CommandStatusDto } from "../api/endpoints";
import { queryKeys } from "../api/queries";

/** How often to poll a pending command's status. */
export const COMMAND_POLL_MS = 1_000;
/**
 * Extra time after `expiresAt` before the UI declares a timeout on its own. The API flips
 * the record to `timeout` itself; this guard keeps the UI honest if polling keeps failing.
 */
export const CLIENT_TIMEOUT_GRACE_MS = 10_000;

export type CommandRun =
  | { readonly phase: "idle" }
  | { readonly phase: "sending"; readonly command: RedactedCommandParams }
  | {
      readonly phase: "pending";
      readonly command: RedactedCommandParams;
      readonly status: CommandStatusDto;
      readonly pollTrouble: boolean;
    }
  | {
      readonly phase: "applied";
      readonly command: RedactedCommandParams;
      readonly status: CommandStatusDto;
    }
  | {
      readonly phase: "rejected";
      readonly command: RedactedCommandParams;
      readonly status: CommandStatusDto;
    }
  | {
      readonly phase: "timeout";
      readonly command: RedactedCommandParams;
      readonly status: CommandStatusDto;
    }
  | { readonly phase: "error"; readonly command: RedactedCommandParams; readonly error: unknown };

/** True while a command is in flight (controls disable themselves meanwhile). */
export function isBusy(run: CommandRun): boolean {
  return run.phase === "sending" || run.phase === "pending";
}

/**
 * Sends commands to ONE node and tracks the latest one to completion. The node ID is fixed
 * per hook instance, so a command can only ever be addressed to the node being viewed.
 */
export function useCommandRunner(nodeId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const [run, setRun] = useState<CommandRun>({ phase: "idle" });
  // Monotonic token: results of an older send/poll can never overwrite a newer one.
  const generation = useRef(0);

  /** Refreshes everything that reflects device-reported state for this node. */
  const refreshNode = useCallback(() => {
    void qc.invalidateQueries({ queryKey: queryKeys.node(nodeId) });
    void qc.invalidateQueries({ queryKey: queryKeys.commands(nodeId) });
    void qc.invalidateQueries({ queryKey: queryKeys.nodes });
  }, [qc, nodeId]);

  /** Sends a command. Ignored while another one is still in flight. */
  const send = useCallback(
    async (command: CommandParams) => {
      if (isBusy(run)) return;
      const gen = ++generation.current;
      // Only the redacted form is kept in UI state (no pairing passkey lingers in memory).
      const shown = redactCommandParams(command);
      setRun({ phase: "sending", command: shown });
      try {
        const status = await api.sendCommand(nodeId, { command });
        if (gen !== generation.current) return;
        setRun({ phase: "pending", command: shown, status, pollTrouble: false });
      } catch (error) {
        if (gen !== generation.current) return;
        setRun({ phase: "error", command: shown, error });
      }
    },
    [api, nodeId, run],
  );

  /** Clears a finished result (e.g. the user dismissed it). */
  const reset = useCallback(() => {
    generation.current++;
    setRun({ phase: "idle" });
  }, []);

  // Poll while pending. One timer per pending command; stops on any terminal state.
  const pendingCmdId = run.phase === "pending" ? run.status.cmdId : null;
  useEffect(() => {
    if (pendingCmdId === null) return;
    const gen = generation.current;
    // Mutable flag object (not a `let`) so the async tick sees cancellation.
    const life = { stopped: false };
    const isStopped = () => life.stopped;
    const controller = new AbortController();

    const tick = async () => {
      if (isStopped()) return;
      let status: CommandStatusDto | null = null;
      try {
        status = await api.getCommand(nodeId, pendingCmdId, controller.signal);
      } catch {
        status = null;
      }
      if (isStopped() || gen !== generation.current) return;
      setRun((prev) => {
        if (prev.phase !== "pending" || prev.status.cmdId !== pendingCmdId) return prev;
        if (status) {
          switch (status.status) {
            case "applied":
              return { phase: "applied", command: prev.command, status };
            case "rejected":
              return { phase: "rejected", command: prev.command, status };
            case "timeout":
              return { phase: "timeout", command: prev.command, status };
            case "pending":
              break;
          }
        }
        const latest = status ?? prev.status;
        if (Date.now() > Date.parse(latest.expiresAt) + CLIENT_TIMEOUT_GRACE_MS) {
          return { phase: "timeout", command: prev.command, status: latest };
        }
        return { ...prev, status: latest, pollTrouble: status === null };
      });
      if (!isStopped()) timer = setTimeout(() => void tick(), COMMAND_POLL_MS);
    };

    let timer = setTimeout(() => void tick(), COMMAND_POLL_MS);
    return () => {
      life.stopped = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, nodeId, pendingCmdId]);

  // When a command finishes, refresh device-reported state everywhere.
  useEffect(() => {
    if (run.phase === "applied" || run.phase === "rejected" || run.phase === "timeout") {
      refreshNode();
    }
  }, [run.phase, refreshNode]);

  return { run, send, reset };
}
