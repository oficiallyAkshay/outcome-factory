// The request body of each API operation, read from its requestBody schema in docs/openapi.json, so the spec is the one owner of
// what a body may hold. The router (src/api.mjs) checks a body against it before the handler runs.
import { readFileSync } from 'node:fs';
import { check } from './schema.mjs';

const spec = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));

// { schema, required } of a JSON body for "PUT /api/config/models" (path in :name form), or null when the operation takes none.
export function bodySpec(method, path) {
  const op = spec.paths[path.replace(/:(\w+)/g, '{$1}')]?.[method.toLowerCase()];
  const schema = op?.requestBody?.content?.['application/json']?.schema;
  // $ref "#/components/schemas/X" resolves against the spec's own components, which ride along on the root of the schema.
  return schema ? { schema: { ...schema, components: spec.components }, required: op.requestBody.required === true } : null;
}

// The faults of a body against its schema, each "$.field: message"; none when it fits.
export const bodyFaults = (schema, value) => check(schema, value);
