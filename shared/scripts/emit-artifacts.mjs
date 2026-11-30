#!/usr/bin/env node
/**
 * Emits generated contract artifacts from the compiled zod schemas (dist/):
 *   shared/json-schema/<message>.schema.json   wire message JSON Schemas (2020-12)
 *   shared/json-schema/catalog.json            code tables shared with firmware
 *   docs/api/openapi.yaml                      OpenAPI 3.1 document
 * With `--check`, writes nothing and exits 1 if any committed artifact is stale (CI gate).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { WIRE_SCHEMAS, buildOpenApiDocument, renderCatalog, renderWireSchema } from '../dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const repoRoot = join(pkgRoot, '..');
const check = process.argv.includes('--check');

/** Builds the map of output path -> file content. */
function artifacts() {
  const out = new Map();
  for (const [name, schema] of Object.entries(WIRE_SCHEMAS)) {
    out.set(join(pkgRoot, 'json-schema', `${name}.schema.json`), `${JSON.stringify(renderWireSchema(name, schema), null, 2)}\n`);
  }
  out.set(join(pkgRoot, 'json-schema', 'catalog.json'), `${JSON.stringify(renderCatalog(), null, 2)}\n`);
  const header = '# GENERATED FILE - do not edit. Source: shared/src/api (run `npm run build` in shared/).\n';
  out.set(join(repoRoot, 'docs', 'api', 'openapi.yaml'), header + stringify(buildOpenApiDocument(), { lineWidth: 0 }));
  return out;
}

let stale = 0;
for (const [path, content] of artifacts()) {
  const rel = relative(repoRoot, path).replaceAll('\\', '/');
  if (check) {
    let current = '';
    try {
      current = readFileSync(path, 'utf8');
    } catch {
      /* missing counts as stale */
    }
    if (current.replace(/\r\n/g, '\n') !== content) {
      console.error(`stale: ${rel}`);
      stale++;
    }
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    console.log(`wrote ${rel}`);
  }
}
if (stale) {
  console.error(`${stale} generated artifact(s) out of date; run \`npm run build\` in shared/.`);
  process.exit(1);
}
