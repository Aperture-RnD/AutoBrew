/**
 * Identifier formats. Identifiers appear inside MQTT topics and DynamoDB keys, so their
 * alphabets exclude every character with meaning there: `/`, `+`, `#` (MQTT) and `#`
 * (our key delimiter). That makes topic/key injection impossible by construction.
 */
import { z } from 'zod';

/**
 * Shared shape for node and gateway IDs: 3-32 chars of `[a-z0-9-]`, starting and ending
 * with an alphanumeric. Lower-case only so IDs compare byte-for-byte everywhere
 * (IoT policy variables, DynamoDB keys and C `strcmp` are all case-sensitive).
 */
export const DEVICE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30})[a-z0-9]$/;

/** Prefix used when a node ID is derived from its 64-bit hardware UID (see firmware/protocol). */
export const NODE_ID_PREFIX = 'n-';
/** Prefix used when a gateway ID is derived from its 48-bit factory MAC. */
export const GATEWAY_ID_PREFIX = 'gw-';

/** Node ID, e.g. `n-1a2b3c4d5e6f7081`. Unique per sensor node (shown by `autobrew label` on its USB console). */
export const NodeId = z.string().regex(DEVICE_ID_PATTERN, 'invalid node ID');
export type NodeId = z.infer<typeof NodeId>;

/** Gateway ID, e.g. `gw-a1b2c3d4e5f6`. Equals the AWS IoT Thing name and the mTLS cert CN. */
export const GatewayId = z.string().regex(DEVICE_ID_PATTERN, 'invalid gateway ID');
export type GatewayId = z.infer<typeof GatewayId>;

/**
 * Command / batch correlation ID: a lower-case RFC 9562 UUID, version 4 (random) or 7
 * (time-ordered). On the BLE link it travels as 16 raw bytes.
 */
export const CMD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const CorrelationId = z.string().regex(CMD_ID_PATTERN, 'invalid UUID (v4/v7, lower-case)');
export type CorrelationId = z.infer<typeof CorrelationId>;

/** Cognito `sub` (UUID). Never accepted from clients; taken from the verified JWT only. */
export const UserSub = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * Claim code given to the owner when the node is provisioned: 16 Crockford base32 symbols in 4 groups
 * (`7KQ2-M9XD-4HPT-B0ZR`) = 80 bits of entropy, so it cannot be guessed online even
 * without the API's rate limiting. Crockford base32 omits I, L, O, U to avoid misreads.
 * Clients normalize user input with {@link normalizeClaimCode} before sending.
 */
export const CLAIM_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}$/;
export const ClaimCode = z.string().regex(CLAIM_CODE_PATTERN, 'invalid claim code');
export type ClaimCode = z.infer<typeof ClaimCode>;

/**
 * Normalizes user-typed claim codes: upper-cases, drops spaces/hyphens, maps the
 * Crockford look-alikes (I/L -> 1, O -> 0), and re-inserts hyphens every 4 symbols.
 * Returns `null` if the result still isn't a valid claim code.
 */
export function normalizeClaimCode(input: string): string | null {
  if (input.length > 64) return null;
  const compact = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  if (compact.length !== 16) return null;
  const grouped = compact.match(/.{4}/g)?.join('-') ?? '';
  return CLAIM_CODE_PATTERN.test(grouped) ? grouped : null;
}

/**
 * Derives the canonical node ID from the node's 64-bit hardware UID (nRF52840 FICR
 * DEVICEID). Must match `AB_NODE_ID_FMT` in firmware/protocol/autobrew_protocol.h.
 */
export function nodeIdFromUid(uid: bigint): string {
  if (uid < 0n || uid > 0xffff_ffff_ffff_ffffn) throw new RangeError('uid must be a u64');
  return `${NODE_ID_PREFIX}${uid.toString(16).padStart(16, '0')}`;
}

/** Inverse of {@link nodeIdFromUid}; returns `null` for IDs not derived from a UID. */
export function uidFromNodeId(nodeId: string): bigint | null {
  const m = /^n-([0-9a-f]{16})$/.exec(nodeId);
  return m?.[1] === undefined ? null : BigInt(`0x${m[1]}`);
}
