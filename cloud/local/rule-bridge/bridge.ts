// SPDX-License-Identifier: UNLICENSED
/**
 * Rule-bridge: the local stand-in for the AWS IoT Rule + ingest Lambda.
 *
 * Connects to the local broker as the privileged-but-read-only service identity
 * `svc.rule-bridge` (mTLS; ACL grants read on uplink topics only), subscribes to the
 * same topic filters as the IoT Rules, and feeds each message to the shared ingest core.
 *
 * Delivery semantics match AWS: at-least-once. Messages are handled one at a time and
 * PUBACKed only after the store writes (or the DLQ write) finished, so a crash mid-way
 * means redelivery, which the idempotent conditional writes absorb. A persistent session
 * (clean=false) keeps QoS 1 messages queued in the broker while the bridge is down.
 */
import mqtt, { type IPublishPacket, type MqttClient } from "mqtt";
import { TOPIC_ROOT } from "@autobrew/shared";
import { mqttOptionsFor, type IdentityOptions } from "../lib/mqtt-identity.ts";
import { toDlqEntry, type DeadLetterSink } from "./dlq.ts";
import {
  ingestMessage,
  type IngestOutcome,
  type IngestStore,
  type InboundMessage,
} from "../../lambdas/core/ingest.ts";

/** IoT Rule topic filters (one rule per uplink kind, plus gateway presence). */
export const RULE_FILTERS = [
  `${TOPIC_ROOT}/gw/+/node/+/telemetry`,
  `${TOPIC_ROOT}/gw/+/node/+/state`,
  `${TOPIC_ROOT}/gw/+/node/+/backfill`,
  `${TOPIC_ROOT}/gw/+/node/+/cmd/ack`,
  `${TOPIC_ROOT}/gw/+/status`,
] as const;

/** Structured log sink (JSON lines; never payloads, keys or tokens). */
export type Logger = (
  level: "info" | "warn" | "error",
  msg: string,
  fields?: Record<string, unknown>,
) => void;

/** Default logger: one JSON object per line on stdout/stderr. */
export const jsonLogger: Logger = (level, msg, fields = {}) => {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    svc: "rule-bridge",
    msg,
    ...fields,
  });
  if (level === "error") console.error(line);
  else console.log(line);
};

/** Options for {@link startRuleBridge}. */
export interface RuleBridgeOptions {
  store: IngestStore;
  dlq: DeadLetterSink;
  /** Broker identity (cert CN). Default `svc.rule-bridge`; tests use `svc.itest`. */
  identity?: string;
  mqtt?: IdentityOptions;
  log?: Logger;
  /** Store retries before a message is dead-lettered as `store_error`. */
  storeRetries?: number;
  /** Called after every message (tests observe outcomes through this). */
  onOutcome?: (msg: InboundMessage, outcome: IngestOutcome) => void;
}

/** Running bridge handle. */
export interface RuleBridge {
  readonly client: MqttClient;
  readonly stats: Record<string, number>;
  stop(): Promise<void>;
}

/** Sleeps `ms` milliseconds. */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Full-jitter exponential backoff: random in [0, min(cap, base·2^attempt)]. */
export function backoffMs(attempt: number, baseMs = 500, capMs = 30_000): number {
  return Math.floor(Math.random() * Math.min(capMs, baseMs * 2 ** attempt));
}

/**
 * Processes one message: ingest with bounded retries on store errors, then DLQ on
 * rejection or exhausted retries. Never throws (a thrown error would stall the client).
 */
export async function processMessage(
  msg: InboundMessage,
  o: Required<Pick<RuleBridgeOptions, "store" | "dlq" | "log" | "storeRetries">>,
): Promise<IngestOutcome> {
  let outcome: IngestOutcome | undefined;
  for (let attempt = 0; outcome === undefined; attempt++) {
    try {
      outcome = await ingestMessage(msg, o.store);
    } catch (err) {
      if (attempt >= o.storeRetries) {
        outcome = {
          result: "rejected",
          reason: "store_error",
          detail: [(err as Error).name || "Error"],
        };
      } else {
        o.log("warn", "store error, retrying", { attempt, error: (err as Error).name });
        await sleep(backoffMs(attempt, 200, 5_000));
      }
    }
  }
  if (outcome.result === "rejected") {
    await o.dlq.send(toDlqEntry(msg, outcome));
    o.log("warn", "dead-lettered", {
      reason: outcome.reason,
      gatewayId: outcome.gatewayId,
      nodeId: outcome.nodeId,
      kind: outcome.kind,
    });
  }
  return outcome;
}

/**
 * Connects, subscribes and starts processing. Resolves once subscribed. Reconnects with
 * exponential backoff + jitter (CLAUDE.md §6) until {@link RuleBridge.stop} is called.
 */
export async function startRuleBridge(opts: RuleBridgeOptions): Promise<RuleBridge> {
  const identity = opts.identity ?? "svc.rule-bridge";
  const log = opts.log ?? jsonLogger;
  const deps = { store: opts.store, dlq: opts.dlq, log, storeRetries: opts.storeRetries ?? 3 };
  const stats: Record<string, number> = {};
  let stopping = false;
  let attempt = 0;

  const client = await mqtt.connectAsync({
    ...mqttOptionsFor(identity, { clean: false, ...opts.mqtt }),
  });

  // One message at a time; mqtt.js sends the PUBACK only after `done()` (backpressure).
  client.handleMessage = (packet: IPublishPacket, done) => {
    const msg: InboundMessage = {
      topic: packet.topic,
      payload:
        typeof packet.payload === "string" ? Buffer.from(packet.payload, "utf8") : packet.payload,
      receivedAtMs: Date.now(),
    };
    void processMessage(msg, deps).then((outcome) => {
      const key = outcome.result === "rejected" ? `rejected:${outcome.reason}` : outcome.result;
      stats[key] = (stats[key] ?? 0) + 1;
      opts.onOutcome?.(msg, outcome);
      done();
    });
  };

  /** (Re)subscribes and fails loudly if the ACL refused any filter (misconfiguration). */
  const subscribe = async (): Promise<void> => {
    const granted = await client.subscribeAsync([...RULE_FILTERS], { qos: 1 });
    const refused = granted.filter((g) => g.qos !== 1).map((g) => g.topic);
    if (refused.length > 0) throw new Error(`broker refused subscriptions: ${refused.join(", ")}`);
  };
  await subscribe();
  log("info", "subscribed", { identity, filters: RULE_FILTERS.length });

  client.on("connect", () => {
    attempt = 0;
    log("info", "reconnected", { identity });
    subscribe().catch((err: unknown) => {
      log("error", "resubscribe failed", { error: (err as Error).message });
    });
  });
  client.on("error", (err) => {
    log("error", "mqtt error", { error: err.message });
  });
  client.on("close", () => {
    if (stopping) return;
    const delay = backoffMs(attempt++, 1_000, 30_000);
    log("warn", "connection lost, reconnecting", { inMs: delay });
    setTimeout(() => {
      if (!stopping) client.reconnect();
    }, delay);
  });

  return {
    client,
    stats,
    stop: async () => {
      stopping = true;
      await client.endAsync();
    },
  };
}
