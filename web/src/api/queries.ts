/**
 * TanStack Query hooks: caching, polling and invalidation for device data.
 * Polling intervals are modest; the device reports at most every few seconds and the API
 * derives connectivity, so faster polling would only add cost.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiClientError } from "./client";
import { useApi } from "./ApiContext";
import type { AssistantRequestDto, ClaimNodeRequestDto, NodeSettingsPatchDto } from "./endpoints";

/** Query keys in one place so invalidation can't drift. */
export const queryKeys = {
  nodes: ["nodes"] as const,
  node: (nodeId: string) => ["nodes", nodeId] as const,
  history: (nodeId: string, rangeKey: string) => ["nodes", nodeId, "history", rangeKey] as const,
  commands: (nodeId: string) => ["nodes", nodeId, "commands"] as const,
};

export const DASHBOARD_POLL_MS = 10_000;
export const NODE_POLL_MS = 5_000;
export const HISTORY_POLL_MS = 60_000;

/** Don't retry what can't succeed (auth, validation, ownership, malformed data). */
function shouldRetry(failureCount: number, err: unknown): boolean {
  if (err instanceof ApiClientError) {
    const f = err.failure;
    if (f.kind === "unauthorized" || f.kind === "invalid_response") return false;
    if (f.kind === "http" && f.status < 500 && f.status !== 429) return false;
  }
  return failureCount < 2;
}

/** The caller's nodes for the dashboard. */
export function useNodes() {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.nodes,
    queryFn: ({ signal }) => api.listNodes(signal),
    refetchInterval: DASHBOARD_POLL_MS,
    retry: shouldRetry,
  });
}

/** One node's detail. */
export function useNode(nodeId: string) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.node(nodeId),
    queryFn: ({ signal }) => api.getNode(nodeId, signal),
    refetchInterval: NODE_POLL_MS,
    retry: shouldRetry,
  });
}

/** History for the last `rangeMs` milliseconds. */
export function useHistory(nodeId: string, rangeKey: string, rangeMs: number) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.history(nodeId, rangeKey),
    queryFn: ({ signal }) => {
      const to = new Date();
      return api.getHistory(nodeId, { from: new Date(to.getTime() - rangeMs), to }, signal);
    },
    refetchInterval: HISTORY_POLL_MS,
    retry: shouldRetry,
  });
}

/** Recent commands for a node. */
export function useCommands(nodeId: string) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.commands(nodeId),
    queryFn: ({ signal }) => api.listCommands(nodeId, signal),
    refetchInterval: NODE_POLL_MS * 2,
    retry: shouldRetry,
  });
}

/** Claims a node with its claim code. */
export function useClaimNode() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ClaimNodeRequestDto) => api.claimNode(body),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.nodes }),
  });
}

/** Updates cloud-side settings (names and labels). */
export function useUpdateSettings(nodeId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: NodeSettingsPatchDto) => api.updateSettings(nodeId, patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.nodes }),
  });
}

/** Releases a node from this account. */
export function useReleaseNode(nodeId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.releaseNode(nodeId),
    onSuccess: () => {
      qc.removeQueries({ queryKey: queryKeys.node(nodeId) });
      return qc.invalidateQueries({ queryKey: queryKeys.nodes });
    },
  });
}

/** Asks the read-only assistant one question (never retried: each try counts toward limits). */
export function useAskAssistant() {
  const api = useApi();
  return useMutation({
    mutationFn: (body: AssistantRequestDto) => api.askAssistant(body),
  });
}

export { shouldRetry };
