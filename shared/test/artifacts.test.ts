/**
 * Generated artifacts must be up to date with the zod sources: docs/api/openapi.yaml and
 * shared/json-schema/*. If this fails, run `npm run build` in shared/ and commit.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { WIRE_SCHEMAS, buildOpenApiDocument, renderCatalog, renderWireSchema } from '../src/index.js';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('generated artifacts', () => {
  it('docs/api/openapi.yaml matches the route table and DTOs', () => {
    expect(parse(read('../../docs/api/openapi.yaml'))).toEqual(JSON.parse(JSON.stringify(buildOpenApiDocument())));
  });

  it('wire JSON Schemas and catalog.json are current', () => {
    for (const [name, schema] of Object.entries(WIRE_SCHEMAS)) {
      expect(JSON.parse(read(`../json-schema/${name}.schema.json`)), name).toEqual(
        JSON.parse(JSON.stringify(renderWireSchema(name, schema))),
      );
    }
    expect(JSON.parse(read('../json-schema/catalog.json'))).toEqual(JSON.parse(JSON.stringify(renderCatalog())));
  });

  it('every node-scoped OpenAPI operation documents the ownership check and 404', () => {
    const doc = buildOpenApiDocument() as { paths: Record<string, Record<string, { description: string; responses: Record<string, unknown> }>> };
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (!path.includes('{nodeId}')) continue;
      for (const op of Object.values(ops)) {
        expect(op.description).toContain('BOLA');
        expect(op.responses).toHaveProperty('404');
        expect(op.responses).toHaveProperty('401');
      }
    }
  });
});
