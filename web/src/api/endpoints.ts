/**
 * Typed wrappers for every REST route the web app uses (docs/api/openapi.yaml).
 * Requests are validated with the same `shared/` schemas the API uses before they are sent,
 * path IDs are validated and URI-encoded, and responses are validated by the client.
 */
import {
  AssistantRequest,
  AssistantResponse,
  ClaimNodeRequest,
  CommandList,
  CommandRequest,
  CommandStatus,
  CorrelationId,
  HISTORY_LIMIT_MAX,
  HistoryPage,
  NodeDetail,
  NodeId,
  NodeList,
  NodeSettings,
  NodeSettingsPatch,
} from "@autobrew/shared";
import type { z } from "zod";
import type { ApiClient } from "./client";

export type NodeListDto = z.infer<typeof NodeList>;
export type NodeSummaryDto = NodeListDto["items"][number];
export type NodeDetailDto = z.infer<typeof NodeDetail>;
export type HistoryPageDto = z.infer<typeof HistoryPage>;
export type HistoryPointDto = HistoryPageDto["items"][number];
export type CommandStatusDto = z.infer<typeof CommandStatus>;
export type CommandListDto = z.infer<typeof CommandList>;
export type NodeSettingsDto = z.infer<typeof NodeSettings>;
export type ClaimNodeRequestDto = z.infer<typeof ClaimNodeRequest>;
export type CommandRequestDto = z.infer<typeof CommandRequest>;
export type NodeSettingsPatchDto = z.infer<typeof NodeSettingsPatch>;
export type AssistantRequestDto = z.infer<typeof AssistantRequest>;
export type AssistantResponseDto = z.infer<typeof AssistantResponse>;

/**
 * The assistant waits on an LLM (the API allows it up to about 25 s), so its request gets
 * a longer timeout than the default 15 s.
 */
export const ASSISTANT_TIMEOUT_MS = 35_000;

/** Validates and encodes a node ID path segment (throws on anything outside the ID alphabet). */
function nodePath(nodeId: string): string {
  return `/nodes/${encodeURIComponent(NodeId.parse(nodeId))}`;
}

/** Max history pages fetched for one chart range (bounds work and memory). */
export const HISTORY_MAX_PAGES = 3;

/** Creates the endpoint functions for a client. */
export function createEndpoints(client: ApiClient) {
  return {
    listNodes(signal?: AbortSignal): Promise<NodeListDto> {
      return client.request({ method: "GET", path: "/nodes", schema: NodeList, signal });
    },

    getNode(nodeId: string, signal?: AbortSignal): Promise<NodeDetailDto> {
      return client.request({ method: "GET", path: nodePath(nodeId), schema: NodeDetail, signal });
    },

    claimNode(body: ClaimNodeRequestDto): Promise<NodeDetailDto> {
      return client.request({
        method: "POST",
        path: "/nodes/claim",
        body: ClaimNodeRequest.parse(body),
        schema: NodeDetail,
      });
    },

    releaseNode(nodeId: string): Promise<void> {
      return client.request({ method: "DELETE", path: nodePath(nodeId), schema: null });
    },

    /**
     * Readings in `[from, to)`, following `nextCursor` for up to {@link HISTORY_MAX_PAGES}
     * pages. Returns the points and whether the range was truncated.
     */
    async getHistory(
      nodeId: string,
      range: { from: Date; to: Date },
      signal?: AbortSignal,
    ): Promise<{ items: HistoryPointDto[]; truncated: boolean }> {
      const items: HistoryPointDto[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
        const res = await client.request({
          method: "GET",
          path: `${nodePath(nodeId)}/history`,
          query: {
            from: range.from.toISOString(),
            to: range.to.toISOString(),
            limit: String(HISTORY_LIMIT_MAX),
            src: "all",
            cursor,
          },
          schema: HistoryPage,
          signal,
        });
        items.push(...res.items);
        if (res.nextCursor === null) return { items, truncated: false };
        cursor = res.nextCursor;
      }
      return { items, truncated: true };
    },

    updateSettings(nodeId: string, patch: NodeSettingsPatchDto): Promise<NodeSettingsDto> {
      return client.request({
        method: "PATCH",
        path: `${nodePath(nodeId)}/settings`,
        body: NodeSettingsPatch.parse(patch),
        schema: NodeSettings,
      });
    },

    sendCommand(nodeId: string, body: CommandRequestDto): Promise<CommandStatusDto> {
      return client.request({
        method: "POST",
        path: `${nodePath(nodeId)}/commands`,
        body: CommandRequest.parse(body),
        schema: CommandStatus,
      });
    },

    getCommand(nodeId: string, cmdId: string, signal?: AbortSignal): Promise<CommandStatusDto> {
      const id = encodeURIComponent(CorrelationId.parse(cmdId));
      return client.request({
        method: "GET",
        path: `${nodePath(nodeId)}/commands/${id}`,
        schema: CommandStatus,
        signal,
      });
    },

    /** Asks the read-only assistant. The answer is plain text and must be rendered as text. */
    askAssistant(body: AssistantRequestDto): Promise<AssistantResponseDto> {
      return client.request({
        method: "POST",
        path: "/assistant/chat",
        body: AssistantRequest.parse(body),
        schema: AssistantResponse,
        timeoutMs: ASSISTANT_TIMEOUT_MS,
      });
    },

    listCommands(nodeId: string, signal?: AbortSignal): Promise<CommandListDto> {
      return client.request({
        method: "GET",
        path: `${nodePath(nodeId)}/commands`,
        schema: CommandList,
        signal,
      });
    },
  };
}

export type Endpoints = ReturnType<typeof createEndpoints>;
