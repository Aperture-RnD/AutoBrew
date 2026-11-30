/**
 * REST route table — the single description of every endpoint. `openapi.ts` renders it to
 * docs/api/openapi.yaml, and backend contract tests (phase 2D) can iterate it to prove
 * every route exists, requires auth, and performs the ownership check.
 *
 * Authorization model (OWASP API1 BOLA): every route with `ownership: 'node'` MUST, after
 * verifying the Cognito access token, GetItem `USER#<sub>/NODE#<nodeId>` where `sub`
 * comes ONLY from the verified JWT. Missing item => 404 `not_found` (identical to a
 * nonexistent node). Never trust a user ID from the path, query, or body.
 */
import type { ApiErrorCode } from './errors.js';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** One documented endpoint. Schema references are component names registered in openapi.ts. */
export interface RouteSpec {
  operationId: string;
  method: HttpMethod;
  /** Path relative to the API base (`/v1`), with `{param}` placeholders. */
  path: string;
  tag: 'nodes' | 'commands' | 'assistant' | 'system';
  summary: string;
  description: string;
  /** `cognito` = API Gateway Cognito authorizer, access token. */
  auth: 'cognito' | 'none';
  /** Resource-level authorization performed by the handler. */
  ownership: 'node' | 'none';
  /** Component name of the query-parameter object schema, if any. */
  query?: string;
  /** Component name of the JSON request body, if any. */
  body?: string;
  /** Success status -> component name (or null for no body). */
  success: { status: 200 | 201 | 202 | 204; schema: string | null; description: string };
  /** Error codes this route can return beyond the defaults (401/429/500 for authed routes). */
  errors: ApiErrorCode[];
  /** Per-user rate limit hint for the API (also enforced by usage plan / WAF). */
  rateLimit?: string;
}

/** Shared text appended to every node-scoped route description. */
export const OWNERSHIP_NOTE =
  'Authorization: requires a valid Cognito access token, then the handler checks that ' +
  '`USER#<sub>/NODE#<nodeId>` exists, with `sub` taken only from the verified token. ' +
  'A node owned by another user returns 404 `not_found`, exactly like a nonexistent node (BOLA defense).';

export const ROUTES: readonly RouteSpec[] = [
  {
    operationId: 'getHealth',
    method: 'get',
    path: '/health',
    tag: 'system',
    summary: 'Liveness check',
    description: 'Unauthenticated liveness probe. Returns no data about users or devices.',
    auth: 'none',
    ownership: 'none',
    success: { status: 200, schema: 'HealthResponse', description: 'Service is up.' },
    errors: [],
  },
  {
    operationId: 'listNodes',
    method: 'get',
    path: '/nodes',
    tag: 'nodes',
    summary: 'List my nodes',
    description:
      "Returns the caller's claimed nodes with latest device-reported readings and control state. " +
      'Only nodes linked to the caller (`USER#<sub>` partition, sub from the token) are returned.',
    auth: 'cognito',
    ownership: 'none',
    success: { status: 200, schema: 'NodeList', description: "The caller's nodes." },
    errors: [],
  },
  {
    operationId: 'claimNode',
    method: 'post',
    path: '/nodes/claim',
    tag: 'nodes',
    summary: 'Claim (register) a node',
    description:
      'Links a node to the caller. Requires the node ID AND the claim code printed on the node, verified ' +
      'with a constant-time comparison against a stored scrypt hash. Unknown node and wrong code return the ' +
      'same 404 `not_found`. Re-claiming a node you already own is idempotent (200). A node owned by ' +
      'someone else returns 409 `conflict` (only reachable with a valid code). Strictly rate limited.',
    auth: 'cognito',
    ownership: 'none',
    body: 'ClaimNodeRequest',
    success: { status: 201, schema: 'NodeDetail', description: 'Node claimed.' },
    errors: ['validation_failed', 'not_found', 'conflict', 'unprocessable'],
    rateLimit: '5 attempts / 15 min per user; 20 / hour per source IP',
  },
  {
    operationId: 'getNode',
    method: 'get',
    path: '/nodes/{nodeId}',
    tag: 'nodes',
    summary: 'Node detail',
    description:
      'Latest readings, device-reported control state and configuration, settings, and the connectivity of the ' +
      'gateway the node is bound to (`gateway`: online, since, buffered; ADR-0010). The gateway summary comes from ' +
      'the node provisioning binding, never exposes firmware or other nodes on that gateway, and is null until the ' +
      'cloud has seen the gateway connect or disconnect.',
    auth: 'cognito',
    ownership: 'node',
    success: { status: 200, schema: 'NodeDetail', description: 'The node.' },
    errors: ['validation_failed', 'not_found'],
  },
  {
    operationId: 'releaseNode',
    method: 'delete',
    path: '/nodes/{nodeId}',
    tag: 'nodes',
    summary: 'Release (unclaim) a node',
    description:
      'Removes the ownership link so the node can be claimed again (e.g. when sold). History is retained ' +
      'under the node until TTL expiry but is no longer visible to the former owner.',
    auth: 'cognito',
    ownership: 'node',
    success: { status: 204, schema: null, description: 'Released.' },
    errors: ['validation_failed', 'not_found'],
  },
  {
    operationId: 'getNodeHistory',
    method: 'get',
    path: '/nodes/{nodeId}/history',
    tag: 'nodes',
    summary: 'Reading history',
    description:
      'Paginated readings in `[from, to)` (max 31 days, max 1000 per page), oldest first. Includes live and ' +
      'backfilled readings; `src` distinguishes them.',
    auth: 'cognito',
    ownership: 'node',
    query: 'HistoryQuery',
    success: { status: 200, schema: 'HistoryPage', description: 'A page of history.' },
    errors: ['validation_failed', 'not_found'],
  },
  {
    operationId: 'getNodeSettings',
    method: 'get',
    path: '/nodes/{nodeId}/settings',
    tag: 'nodes',
    summary: 'Get node settings',
    description: 'Cloud-side settings (display name, labels). Device behaviour is changed via commands.',
    auth: 'cognito',
    ownership: 'node',
    success: { status: 200, schema: 'NodeSettings', description: 'Settings.' },
    errors: ['validation_failed', 'not_found'],
  },
  {
    operationId: 'updateNodeSettings',
    method: 'patch',
    path: '/nodes/{nodeId}/settings',
    tag: 'nodes',
    summary: 'Update node settings',
    description: 'Partial update; arrays replace wholesale. Unknown fields are rejected.',
    auth: 'cognito',
    ownership: 'node',
    body: 'NodeSettingsPatch',
    success: { status: 200, schema: 'NodeSettings', description: 'Updated settings.' },
    errors: ['validation_failed', 'not_found'],
  },
  {
    operationId: 'sendCommand',
    method: 'post',
    path: '/nodes/{nodeId}/commands',
    tag: 'commands',
    summary: 'Send a command to one node',
    description:
      "Validates the command against the allowlist and the node's reported capabilities (output/channel " +
      'exist, rule thresholds in range), assigns `cmdId`, a per-node increasing `seq` and `expiresAt`, stores it as ' +
      '`pending`, and publishes it (QoS 1) to `autobrew/v1/gw/{gatewayId}/node/{nodeId}/cmd` — the topic of ' +
      'THIS node only. Returns 202: the command is NOT yet applied. Poll `getCommand` for the device-reported ' +
      'result. 422 when the node has not reported capabilities yet or the command does not fit them.\n\n' +
      'Monitor-only (ADR-0007): commands change modes, indicator overrides, alert rules, the report interval, ' +
      'or identify the node; nothing acts on the brew.\n\n' +
      '**Pairing from the web app (ADR-0006 rev. 2):** `{type: "startPairing", passkey, windowS}` asks the ' +
      "node's bound gateway to bond with it using the 6-digit passkey printed on the node label. It needs no " +
      'reported capabilities (a new node has never connected), its TTL is extended to cover the window, and the ' +
      'passkey is never stored, logged or returned (`command` in responses omits it). The gateway acks it ' +
      '(`origin: gateway`): `applied` once bonded, else `rejected` with `pairing_failed`, `node_unreachable` ' +
      '(node not seen advertising during the window) or `busy`. Rate limit for `startPairing`: 5 / 15 min per node.',
    auth: 'cognito',
    ownership: 'node',
    body: 'CommandRequest',
    success: { status: 202, schema: 'CommandStatus', description: 'Accepted; status `pending`.' },
    errors: ['validation_failed', 'not_found', 'unprocessable', 'service_unavailable'],
    rateLimit: '30 commands / min per user',
  },
  {
    operationId: 'listCommands',
    method: 'get',
    path: '/nodes/{nodeId}/commands',
    tag: 'commands',
    summary: 'Recent commands',
    description: 'Up to 50 most recent commands for the node, newest first.',
    auth: 'cognito',
    ownership: 'node',
    success: { status: 200, schema: 'CommandList', description: 'Recent commands.' },
    errors: ['validation_failed', 'not_found'],
  },
  {
    operationId: 'getCommand',
    method: 'get',
    path: '/nodes/{nodeId}/commands/{cmdId}',
    tag: 'commands',
    summary: 'Command status',
    description:
      '`applied`/`rejected` include the device-reported state from the ack (node acks) or the gateway\'s ' +
      'reason; `timeout` means no ack arrived before expiry. The command must belong to the path node.',
    auth: 'cognito',
    ownership: 'node',
    success: { status: 200, schema: 'CommandStatus', description: 'Command status.' },
    errors: ['validation_failed', 'not_found'],
  },
  {
    operationId: 'assistantChat',
    method: 'post',
    path: '/assistant/chat',
    tag: 'assistant',
    summary: 'Ask the read-only device assistant',
    description:
      "Retrieves the caller's own nodes' latest readings, control state, gateway status and the last 24 hours " +
      'of history (downsampled to hourly statistics) FIRST, then asks the configured LLM (OpenAI-compatible ' +
      'chat completions; model named in `model`). Device data is passed inside a fenced block marked as ' +
      'untrusted data. The assistant has no tools and no write path, so it can never change device state. ' +
      'Each answer names the devices it is about; `citations` list those devices and the STORED values behind ' +
      'the answer (filled in by the API, not by the model). When the data cannot answer the question, ' +
      '`dataSufficient` is false and the answer says so.\n\n' +
      '`nodeIds`, if given, must all be owned by the caller (else 404, like any other node route); otherwise the ' +
      "caller's most recently seen nodes (up to 10) are used. 503 `service_unavailable` when no LLM is " +
      'configured or the provider fails or times out. Answers are plain text; clients must render them as text.',
    auth: 'cognito',
    ownership: 'node',
    body: 'AssistantRequest',
    success: { status: 200, schema: 'AssistantResponse', description: 'Answer with cited devices and values.' },
    errors: ['validation_failed', 'not_found', 'service_unavailable'],
    rateLimit: '20 requests / 15 min and 100 / day per user; at most 600 answer tokens per request',
  },
];
