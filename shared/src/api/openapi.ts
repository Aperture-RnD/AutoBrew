/**
 * Builds the OpenAPI 3.1 document from the route table and the zod DTOs, so the published
 * API docs can never drift from the validators the backend and web actually use.
 * `npm run build` writes it to docs/api/openapi.yaml; a test fails if the file is stale.
 */
import { z } from 'zod';
import { CMD_ID_PATTERN, DEVICE_ID_PATTERN } from '../ids.js';
import {
  AssistantCitation,
  AssistantRequest,
  AssistantResponse,
  ClaimNodeRequest,
  CommandList,
  CommandRequest,
  CommandStatus,
  GatewaySummary,
  HealthResponse,
  HistoryPage,
  HistoryQuery,
  NodeDetail,
  NodeList,
} from './dto.js';
import { API_ERROR_STATUS, ApiError, type ApiErrorCode } from './errors.js';
import { OWNERSHIP_NOTE, ROUTES, type RouteSpec } from './routes.js';
import { NodeSettings, NodeSettingsPatch } from './settings.js';
import { Capabilities, Channel, Output, ReportedControlState, Rule } from '../device/model.js';

/** API version string (SemVer); bump on any contract change. */
export const API_VERSION = '1.3.0';

/** Component schemas exposed in the document (name -> zod schema). */
export const API_COMPONENTS: Record<string, z.ZodType> = {
  ApiError,
  HealthResponse,
  Channel,
  Output,
  Rule,
  Capabilities,
  ReportedControlState,
  NodeSettings,
  NodeSettingsPatch,
  NodeList,
  GatewaySummary,
  NodeDetail,
  ClaimNodeRequest,
  HistoryQuery,
  HistoryPage,
  CommandRequest,
  CommandStatus,
  CommandList,
  AssistantCitation,
  AssistantRequest,
  AssistantResponse,
};

type Json = Record<string, unknown>;

/** Renders all components with cross-references (`$ref`) between registered schemas. */
function renderComponents(): Record<string, Json> {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of Object.entries(API_COMPONENTS)) registry.add(schema, { id });
  const out = z.toJSONSchema(registry, {
    target: 'draft-2020-12',
    io: 'input',
    uri: (id) => `#/components/schemas/${id}`,
  }) as { schemas: Record<string, Json> };
  // Per-component `$schema`/`$id` are redundant inside an OpenAPI 3.1 document.
  for (const s of Object.values(out.schemas)) {
    delete s['$schema'];
    delete s['$id'];
  }
  return out.schemas;
}

const ERROR_DESCRIPTIONS: Record<ApiErrorCode, string> = {
  validation_failed: 'Request failed schema validation (unknown fields are rejected).',
  unauthorized: 'Missing, expired or invalid access token.',
  forbidden: 'Token lacks the required scope.',
  not_found: 'Resource does not exist or is not owned by the caller.',
  conflict: 'Conflicts with current state (e.g. node owned by another account).',
  payload_too_large: 'Request body exceeds the size limit.',
  unsupported_media_type: 'Body must be application/json.',
  unprocessable: 'Well-formed but not applicable to this node (e.g. unknown output).',
  rate_limited: 'Too many requests; retry after the `Retry-After` delay.',
  internal: 'Unexpected server error (no internals are disclosed).',
  service_unavailable: 'A dependency (IoT Core, LLM provider) is temporarily unavailable.',
};

/** Shared error response components, keyed by HTTP status. */
function errorResponses(): Record<string, Json> {
  const res: Record<string, Json> = {};
  for (const [code, status] of Object.entries(API_ERROR_STATUS)) {
    res[`E${String(status)}`] = {
      description: ERROR_DESCRIPTIONS[code as ApiErrorCode],
      ...(status === 429 ? { headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } } } : {}),
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    };
  }
  return res;
}

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });

/** Path parameter definitions. */
const PATH_PARAMS: Record<string, Json> = {
  nodeId: {
    name: 'nodeId',
    in: 'path',
    required: true,
    description: 'Node ID.',
    schema: { type: 'string', pattern: DEVICE_ID_PATTERN.source },
  },
  cmdId: {
    name: 'cmdId',
    in: 'path',
    required: true,
    description: 'Command ID (UUID).',
    schema: { type: 'string', pattern: CMD_ID_PATTERN.source },
  },
};

/** Expands an object schema component into individual query parameters. */
function queryParams(component: string, components: Record<string, Json>): Json[] {
  const schema = components[component];
  const props = (schema?.['properties'] ?? {}) as Record<string, Json>;
  const required = new Set((schema?.['required'] ?? []) as string[]);
  return Object.entries(props).map(([name, s]) => ({ name, in: 'query', required: required.has(name), schema: s }));
}

/** Renders one operation. */
function operation(r: RouteSpec, components: Record<string, Json>): Json {
  const params: Json[] = [];
  for (const m of r.path.matchAll(/\{(\w+)\}/g)) {
    const p = m[1] === undefined ? undefined : PATH_PARAMS[m[1]];
    if (p) params.push(p);
  }
  if (r.query) params.push(...queryParams(r.query, components));

  const errorCodes = new Set<ApiErrorCode>(r.errors);
  if (r.auth === 'cognito') {
    errorCodes.add('unauthorized');
    errorCodes.add('forbidden');
  }
  if (r.body) {
    errorCodes.add('payload_too_large');
    errorCodes.add('unsupported_media_type');
  }
  errorCodes.add('rate_limited');
  errorCodes.add('internal');

  const responses: Json = {
    [String(r.success.status)]: {
      description: r.success.description,
      ...(r.success.schema ? { content: { 'application/json': { schema: ref(r.success.schema) } } } : {}),
    },
  };
  for (const code of [...errorCodes].sort((a, b) => API_ERROR_STATUS[a] - API_ERROR_STATUS[b])) {
    const status = String(API_ERROR_STATUS[code]);
    responses[status] = { $ref: `#/components/responses/E${status}` };
  }

  const description = [
    r.description,
    r.ownership === 'node' ? OWNERSHIP_NOTE : '',
    r.rateLimit ? `Rate limit: ${r.rateLimit}.` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    operationId: r.operationId,
    tags: [r.tag],
    summary: r.summary,
    description,
    security: r.auth === 'cognito' ? [{ cognito: [] }] : [],
    ...(params.length ? { parameters: params } : {}),
    ...(r.body
      ? { requestBody: { required: true, content: { 'application/json': { schema: ref(r.body) } } } }
      : {}),
    responses,
    'x-autobrew-ownership': r.ownership,
  };
}

/** Builds the full OpenAPI 3.1 document as a plain object. */
export function buildOpenApiDocument(): Json {
  const schemas = renderComponents();
  const paths: Record<string, Json> = {};
  for (const r of ROUTES) {
    const item = paths[r.path] ?? {};
    item[r.method] = operation(r, schemas);
    paths[r.path] = item;
  }
  // Query-object schemas are expanded into individual parameters above; they are not
  // referenced as components, so drop them to keep the document free of unused schemas.
  for (const r of ROUTES) if (r.query) Reflect.deleteProperty(schemas, r.query);
  return {
    openapi: '3.1.0',
    info: {
      title: 'AutoBrew API',
      version: API_VERSION,
      summary: 'Fermentation monitoring API (monitor-only: indicators, alert rules, pairing).',
      description:
        'GENERATED from shared/src/api (zod schemas + route table) by `npm run build` in shared/. ' +
        'Do not edit by hand.\n\nAll routes are served over HTTPS only (TLS 1.2+, HSTS). Authenticated ' +
        'routes need a Cognito **access token** (`Authorization: Bearer <token>`). Every object schema rejects ' +
        'unknown fields. Device control is asynchronous: commands return 202 and the UI shows only the ' +
        'device-reported result.',
      license: { name: 'Proprietary', identifier: 'LicenseRef-AutoBrew-Proprietary' },
    },
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    servers: [
      {
        url: 'https://{apiHost}/v1',
        description: 'Deployed API (host comes from deployment config; never committed).',
        variables: { apiHost: { default: 'localhost:8443', description: 'API host name.' } },
      },
    ],
    security: [{ cognito: [] }],
    tags: [
      { name: 'system', description: 'Service health.' },
      { name: 'nodes', description: 'Node registration, status, history and settings.' },
      { name: 'commands', description: 'Device commands and their device-reported results.' },
      { name: 'assistant', description: 'Read-only AI device assistant.' },
    ],
    paths,
    components: {
      securitySchemes: {
        cognito: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description:
            'Amazon Cognito user pool access token (SRP sign-in in the SPA). The Cognito authorizer and the ' +
            'handler (aws-jwt-verify) both verify signature, issuer, audience/client_id, expiry and ' +
            '`token_use = access`. The caller identity is the token `sub` only.',
        },
      },
      schemas,
      responses: errorResponses(),
    },
  };
}
