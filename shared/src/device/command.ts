/**
 * Cloud -> device commands (topic `.../node/{nodeId}/cmd`).
 *
 * Command lifecycle (docs/architecture.md), and which layer enforces what:
 *  1. API: JWT -> ownership -> {@link CommandParams} allowlist -> capability check.
 *  2. API assigns `cmdId` (UUID), `seq` (per-node strictly increasing counter) and
 *     `expiresAt`, stores `CMD#<cmdId>` as pending (with the pairing passkey REDACTED, see
 *     {@link redactCommandParams}), publishes a {@link Command} (QoS 1).
 *  3. Gateway re-validates (schema, topic nodeId == body nodeId, not expired). Node
 *     commands are written in binary form ONLY to the BLE connection whose bonded identity
 *     is that node; GATEWAY-EXECUTED commands (`startPairing`) are handled by the gateway
 *     itself and never go on air.
 *  4. Node re-validates (target UID, length/type, ranges, `seq` > last accepted seq,
 *     remaining TTL), applies, and notifies an ack that carries its resulting *reported*
 *     state.
 * Every layer re-checks because none trusts the one upstream of it (Zero Trust).
 *
 * Monitor-only (ADR-0007): commands change what the node *reports and signals* (mode,
 * indicator override, alert rules, interval, identify) — never anything acting on the brew.
 */
import { z } from 'zod';
import { EpochMs, U32_MAX, WireVersion } from '../common.js';
import { CorrelationId, NodeId } from '../ids.js';
import { Mode, OutputIndex, OutputLevel, OutputState, ReportIntervalS, Rule } from './model.js';

/** Minimum command time-to-live: shorter than this cannot survive one MQTT + BLE hop. */
export const COMMAND_TTL_MIN_S = 5;
/** Maximum TTL: a stale command (e.g. "silence the buzzer") must never be applied minutes later. */
export const COMMAND_TTL_MAX_S = 300;
/** Default TTL when the client does not specify one. */
export const COMMAND_TTL_DEFAULT_S = 30;
/** Allowed clock skew between cloud and gateway when checking expiry. */
export const CLOCK_SKEW_MS = 2_000;
/**
 * Grace period after `expiresAt` before the API reports an unacknowledged command as
 * `timeout` (covers ack transit time for a command applied just before expiry).
 */
export const COMMAND_ACK_GRACE_MS = 5_000;

/** Command sequence numbers are u32, never 0 (0 means "nothing accepted yet" on the node). */
export const CommandSeq = z.int().min(1).max(U32_MAX);

/* ---- Pairing (ADR-0006 rev. 2) ------------------------------------------------------ */

/** Gateway pairing window bounds (seconds). */
export const PAIRING_WINDOW_MIN_S = 30;
export const PAIRING_WINDOW_MAX_S = 240;
export const PAIRING_WINDOW_DEFAULT_S = 120;
/** Extra TTL the API adds on top of the window so the ack can still be correlated. */
export const PAIRING_TTL_MARGIN_S = 30;

/**
 * The node's static 6-digit BLE passkey (shown by `autobrew label` on its USB console).
 * Sensitive: the owner types it into the web app; it travels only inside the MQTT command
 * to the bound gateway (mTLS), is held in gateway RAM for the window and then wiped. It is
 * never stored in DynamoDB, returned by the API, or written to any log
 * (see {@link redactCommandParams}).
 */
export const BlePasskey = z.string().regex(/^\d{6}$/, 'passkey must be 6 digits');

/* ---- Command parameter variants ------------------------------------------------------
 * Each variant is declared as a plain *shape* so it can be used both on its own (API
 * request) and merged into the envelope (MQTT command) while staying strict:
 * z.intersection of two strict objects would reject each other's keys.
 */

/** Switch between automatic (rule-driven indicators) and manual (override) mode. */
const setModeShape = { type: z.literal('setMode'), mode: Mode };

/**
 * Manually drive one indicator (e.g. silence a buzzer, test an LED). Only valid in `manual`
 * mode: in `auto` the node rejects it with reason `wrong_mode` (explicit beats a silent mode
 * switch). The ack's reported state shows what actually happened.
 * `level` (brightness/volume %) is only allowed with `state: "on"` (checked in {@link refineParams}).
 */
const setOutputShape = {
  type: z.literal('setOutput'),
  output: OutputIndex,
  state: OutputState,
  level: OutputLevel.optional(),
};

/** Create/replace the alert rule for `rule.output`. */
const setRuleShape = { type: z.literal('setRule'), rule: Rule };

/** Change how often the node reports telemetry. */
const setReportIntervalShape = { type: z.literal('setReportInterval'), intervalS: ReportIntervalS };

/** Blink the node's status LED so the brewer can find it physically. Harmless by design. */
const identifyShape = { type: z.literal('identify'), durationS: z.int().min(1).max(60) };

/** Ask the node to publish a fresh `state` message (UI refresh / seq resync). */
const requestStateShape = { type: z.literal('requestState') };

/** Pairing window length shared by the full and the redacted `startPairing` shapes. */
const PairingWindowS = z.int().min(PAIRING_WINDOW_MIN_S).max(PAIRING_WINDOW_MAX_S);

/**
 * GATEWAY-EXECUTED: open a bounded pairing window on the node's bound gateway so it bonds
 * with this node using LESC passkey entry (ADR-0006 rev. 2). Lets nodes without a button be
 * paired from the web app. The gateway never forwards this on air (the node already knows
 * its own passkey); it acks with `origin: "gateway"`, `applied` once bonded (or already
 * bonded), else `rejected` with `pairing_failed` / `node_unreachable` / `busy` / `expired`.
 */
const startPairingShape = {
  type: z.literal('startPairing'),
  passkey: BlePasskey,
  windowS: PairingWindowS,
};

/** On-air command type codes; mirror `AB_CMD_*` in autobrew_protocol.h. Append-only. */
export const COMMAND_TYPES = {
  setMode: 1,
  setOutput: 2,
  setRule: 3,
  setReportInterval: 4,
  identify: 5,
  requestState: 6,
  startPairing: 7,
} as const;
export type CommandType = keyof typeof COMMAND_TYPES;
export const COMMAND_TYPE_NAMES = Object.keys(COMMAND_TYPES) as [CommandType, ...CommandType[]];
export const CommandTypeSchema = z.enum(COMMAND_TYPE_NAMES);

/** Command types the GATEWAY executes itself (never sent over BLE). */
export const GATEWAY_COMMAND_TYPES: readonly CommandType[] = ['startPairing'];

/** True if the gateway handles `type` itself instead of forwarding it to the node. */
export function isGatewayCommand(type: CommandType): boolean {
  return GATEWAY_COMMAND_TYPES.includes(type);
}

/** Cross-field checks a discriminated union of plain objects cannot express. */
function refineParams(p: { type: string; state?: string; level?: number | undefined }, ctx: z.RefinementCtx): void {
  if (p.type === 'setOutput' && p.level !== undefined && p.state !== 'on') {
    ctx.addIssue({ code: 'custom', path: ['level'], message: 'level only allowed with state "on"' });
  }
}

/** All command parameter variants, discriminated on `type` (the allowlist). */
export const CommandParams = z
  .discriminatedUnion('type', [
    z.strictObject(setModeShape),
    z.strictObject(setOutputShape),
    z.strictObject(setRuleShape),
    z.strictObject(setReportIntervalShape),
    z.strictObject(identifyShape),
    z.strictObject(requestStateShape),
    z.strictObject(startPairingShape),
  ])
  .superRefine(refineParams);
export type CommandParams = z.infer<typeof CommandParams>;

/**
 * Command parameters as STORED (`CMD#` items) and RETURNED by the API: identical to
 * {@link CommandParams} except that `startPairing` carries no passkey.
 */
export const RedactedCommandParams = z
  .discriminatedUnion('type', [
    z.strictObject(setModeShape),
    z.strictObject(setOutputShape),
    z.strictObject(setRuleShape),
    z.strictObject(setReportIntervalShape),
    z.strictObject(identifyShape),
    z.strictObject(requestStateShape),
    z.strictObject({ type: z.literal('startPairing'), windowS: PairingWindowS }),
  ])
  .superRefine(refineParams);
export type RedactedCommandParams = z.infer<typeof RedactedCommandParams>;

/** Removes the pairing passkey before a command is stored, returned or logged. */
export function redactCommandParams(p: CommandParams): RedactedCommandParams {
  if (p.type === 'startPairing') return { type: 'startPairing', windowS: p.windowS };
  return p;
}

/**
 * TTL (seconds) the API must give a command: the client's choice (default 30 s) for node
 * commands; for `startPairing` at least the window plus a margin, capped at the maximum,
 * so the gateway can still ack once pairing finishes.
 */
export function commandTtlS(p: CommandParams, requestedTtlS?: number): number {
  const ttl = requestedTtlS ?? COMMAND_TTL_DEFAULT_S;
  if (p.type !== 'startPairing') return ttl;
  return Math.min(COMMAND_TTL_MAX_S, Math.max(ttl, p.windowS + PAIRING_TTL_MARGIN_S));
}

/** Envelope fields the cloud adds to every command before publishing. */
const envelopeShape = {
  v: WireVersion,
  cmdId: CorrelationId,
  nodeId: NodeId,
  seq: CommandSeq,
  issuedAt: EpochMs,
  expiresAt: EpochMs,
};

/**
 * MQTT command message = envelope + one parameter variant (flat object).
 * Invariants: `COMMAND_TTL_MIN_S <= expiresAt - issuedAt <= COMMAND_TTL_MAX_S` (seconds);
 * for `startPairing` the TTL also covers the whole pairing window.
 * Freshness against the receiver's clock is checked separately by {@link checkCommandFreshness},
 * because a schema cannot know "now".
 */
export const Command = z
  .discriminatedUnion('type', [
    z.strictObject({ ...envelopeShape, ...setModeShape }),
    z.strictObject({ ...envelopeShape, ...setOutputShape }),
    z.strictObject({ ...envelopeShape, ...setRuleShape }),
    z.strictObject({ ...envelopeShape, ...setReportIntervalShape }),
    z.strictObject({ ...envelopeShape, ...identifyShape }),
    z.strictObject({ ...envelopeShape, ...requestStateShape }),
    z.strictObject({ ...envelopeShape, ...startPairingShape }),
  ])
  .superRefine((c, ctx) => {
    refineParams(c, ctx);
    const ttlMs = c.expiresAt - c.issuedAt;
    if (ttlMs < COMMAND_TTL_MIN_S * 1000 || ttlMs > COMMAND_TTL_MAX_S * 1000) {
      ctx.addIssue({
        code: 'custom',
        path: ['expiresAt'],
        message: `expiresAt - issuedAt must be ${String(COMMAND_TTL_MIN_S)}..${String(COMMAND_TTL_MAX_S)} s`,
      });
    }
    if (c.type === 'startPairing' && ttlMs < c.windowS * 1000) {
      ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'TTL must cover the pairing window' });
    }
  });
export type Command = z.infer<typeof Command>;

/** Result of a freshness check. */
export type FreshnessResult =
  | { ok: true; remainingMs: number }
  | { ok: false; reason: 'expired' | 'not_yet_valid' };

/**
 * Checks a command against the receiver's clock. Gateways call this before forwarding
 * (and ack `rejected/expired` on failure); the remaining TTL is what goes on the BLE
 * link, because nodes have no wall clock. Tolerates {@link CLOCK_SKEW_MS} of skew for
 * commands that appear to be issued slightly in the future.
 */
export function checkCommandFreshness(
  cmd: { issuedAt: number; expiresAt: number },
  nowMs: number,
): FreshnessResult {
  if (cmd.issuedAt > nowMs + CLOCK_SKEW_MS) return { ok: false, reason: 'not_yet_valid' };
  if (nowMs >= cmd.expiresAt) return { ok: false, reason: 'expired' };
  return { ok: true, remainingMs: cmd.expiresAt - nowMs };
}
