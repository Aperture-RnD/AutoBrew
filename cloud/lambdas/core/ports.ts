// SPDX-License-Identifier: UNLICENSED
/**
 * Ports of the API core (hexagonal architecture). The core in this directory never
 * imports an AWS SDK, an MQTT client or an HTTP server: everything with a side effect
 * reaches it through these interfaces. Adapters:
 *  - adapters/aws/    DynamoDB (AWS and DynamoDB Local), IoT Data publish, Cognito JWT
 *  - adapters/local/  MQTT publish as `svc.api` (Mosquitto), generic JWKS JWT verifier
 *  - adapters/memory/ in-memory store and publisher for unit tests
 * The same core therefore runs in the per-route Lambdas and in the local API server.
 */
import type {
  CommandItem,
  GatewayStatusItem,
  HistoryItem,
  HistorySource,
  LatestItem,
  NodeMetaItem,
  NodeSettings,
  OwnershipItem,
} from "@autobrew/shared";

/** Outcome of an atomic claim attempt. */
export type ClaimResult = "claimed" | "already_owned" | "owned_by_other" | "unknown_node";

/** One page of a history query. `lastSk` is the sort key to continue after, or null. */
export interface HistoryPageResult {
  items: HistoryItem[];
  lastSk: string | null;
}

/** Outcome of consuming one unit of a fixed-window rate limit. */
export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the current window ends (for `Retry-After`). */
  retryAfterS: number;
}

/**
 * Storage used by the API handlers. Every method is ONE DynamoDB request (or one
 * transaction) whose key and condition are documented on the adapter; none takes a user
 * ID from anywhere but the verified token (callers pass `sub` from {@link TokenVerifier}).
 */
export interface ApiStore {
  /** USER#sub/NODE#id — the BOLA check. null = not owned (or no such node). */
  getOwnership(sub: string, nodeId: string): Promise<OwnershipItem | null>;
  /** All ownership edges of `sub` (bounded by `limit`). */
  listOwnerships(sub: string, limit: number): Promise<OwnershipItem[]>;
  /** NODE#id/LATEST. */
  getLatest(nodeId: string): Promise<LatestItem | null>;
  /** NODE#id/LATEST for several nodes (≤ 100). */
  batchGetLatest(nodeIds: readonly string[]): Promise<Map<string, LatestItem>>;
  /** NODE#id/META (consistent read): binding, claim verifier, owner, cmdSeq. */
  getMeta(nodeId: string): Promise<NodeMetaItem | null>;
  /**
   * Atomically links `sub` to the node: META.ownerSub (only if unowned or already `sub`)
   * and the USER#sub/NODE#id edge (only if absent), in one transaction.
   */
  claimNode(sub: string, nodeId: string, edge: OwnershipItem): Promise<ClaimResult>;
  /** Atomically removes the edge and META.ownerSub (only if `sub` owns it). */
  releaseNode(sub: string, nodeId: string): Promise<boolean>;
  /** Replaces the settings on an existing edge; null if the edge vanished. */
  updateSettings(sub: string, nodeId: string, settings: NodeSettings): Promise<NodeSettings | null>;
  /**
   * TS# items with `fromSk <= sk <= toSk` (inclusive), ascending, after `afterSk` if given,
   * at most `limit` evaluated items, optionally filtered by `src`.
   */
  queryHistory(
    nodeId: string,
    q: { fromSk: string; toSk: string; afterSk?: string; limit: number; src?: HistorySource },
  ): Promise<HistoryPageResult>;
  /** META.cmdSeq += 1 (atomic); returns the new value, or null if META is missing. */
  nextCommandSeq(nodeId: string): Promise<number | null>;
  /** Puts a new CMD# item (`attribute_not_exists(sk)`). */
  putCommand(item: CommandItem): Promise<void>;
  /** Marks a still-pending command as rejected/internal (publish failed). */
  failCommand(nodeId: string, cmdId: string, atIso: string): Promise<void>;
  /** NODE#id/CMD#cmdId. */
  getCommand(nodeId: string, cmdId: string): Promise<CommandItem | null>;
  /** Most recent commands of a node, newest first (cmdIds are UUIDv7 = time-ordered). */
  listCommands(nodeId: string, limit: number): Promise<CommandItem[]>;
  /** GW#id/STATUS (ADR-0010). */
  getGatewayStatus(gatewayId: string): Promise<GatewayStatusItem | null>;
  /** Consumes one unit of `bucket`/`id`'s current fixed window (ADR-0012). */
  consumeRateLimit(
    bucket: string,
    id: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitResult>;
}

/**
 * Publishes a command to the node's `cmd` topic with QoS 1. AWS: IoT Data Plane as the
 * sendCommand Lambda's role; local: MQTT as `svc.api`, the only identity whose ACL may
 * write `cmd` topics. Resolves only once the broker accepted the message (PUBACK / 200).
 */
export interface CommandPublisher {
  publish(topic: string, payload: string): Promise<void>;
}

/** Verified caller identity. `sub` is the ONLY user identifier the handlers ever use. */
export interface Caller {
  sub: string;
}

/**
 * Verifies a Cognito-style access token (signature via JWKS, issuer, expiry,
 * `token_use = access`, `client_id`, scope). Throws on anything invalid; adapters never
 * include the token in errors.
 */
export interface TokenVerifier {
  verifyAccessToken(token: string): Promise<Caller>;
}

/** Signs and checks opaque history cursors (HMAC; key from Secrets Manager in AWS). */
export interface CursorSigner {
  sign(data: Uint8Array): Promise<Uint8Array>;
}

/** Structured logger. Fields must never contain tokens, request bodies or passkeys. */
export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** One chat message sent to the LLM. The assistant never sends tool definitions. */
export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** One completion request (ADR-0005). */
export interface LlmRequest {
  messages: LlmMessage[];
  /** Hard cap on generated tokens (the per-request token budget). */
  maxTokens: number;
  temperature: number;
  /** Total time the adapter may spend, including its one retry. */
  deadlineMs: number;
  /** Correlation ID for logs (never the prompt). */
  requestId: string;
}

/** Token counts as reported by the provider (null when it reports none). */
export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
}

/** A completion. `text` is untrusted model output; the core validates and caps it. */
export interface LlmResult {
  text: string;
  /** Model identifier the provider says it used (falls back to the configured one). */
  model: string;
  usage: LlmUsage | null;
  attempts: number;
}

/**
 * Why a completion failed. Every reason maps to a 503 for the caller; the reason is only
 * logged. `auth` means the provider rejected the key (rotate or set it in Secrets Manager).
 */
export type LlmFailureReason =
  | "not_configured"
  | "auth"
  | "rate_limited"
  | "timeout"
  | "network"
  | "http_error"
  | "invalid_response";

/** Thrown by LLM adapters. The message never contains the key, prompt or response body. */
export class LlmError extends Error {
  readonly reason: LlmFailureReason;
  readonly status: number | null;

  /** @param reason failure class @param status provider HTTP status, if any */
  constructor(reason: LlmFailureReason, status: number | null = null) {
    super(`llm ${reason}${status === null ? "" : ` ${String(status)}`}`);
    this.name = "LlmError";
    this.reason = reason;
    this.status = status;
  }
}

/**
 * Text-completion port of the read-only assistant (ADR-0005). Deliberately has NO tool or
 * function-calling surface: whatever the model says, it cannot act. Adapters:
 * adapters/llm/openai-compatible.ts (real provider over HTTPS) and adapters/llm/mock-llm.ts
 * (deterministic, for tests and the local stack).
 */
export interface LlmProvider {
  /** Configured model identifier (returned to clients: "name the LLM used"). */
  readonly model: string;
  complete(req: LlmRequest): Promise<LlmResult>;
}

/** Everything a handler may touch. */
export interface ApiDeps {
  store: ApiStore;
  /** Lazily created: only the sendCommand route needs publish rights. */
  publisher: () => Promise<CommandPublisher>;
  verifier: TokenVerifier;
  /** Lazily created: only the history route needs the cursor key. */
  cursorSigner: () => Promise<CursorSigner>;
  log: Logger;
  now: () => number;
  /** UUIDv7 generator (command IDs). */
  newCmdId: () => string;
  /** Service version reported by /health. */
  version: string;
  /**
   * Lazily created LLM provider for the assistant route only. Absent (or resolving to null)
   * when no provider is configured: the route then answers 503 without calling anything.
   */
  assistant?: () => Promise<LlmProvider | null>;
}
