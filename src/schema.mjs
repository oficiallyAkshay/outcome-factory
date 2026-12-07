// A small JSON Schema checker: type, required, properties, enum, items, minItems, minimum.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'schemas');
export const SCHEMAS = Object.fromEntries(
  readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
    const s = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    return [s.$id, s];
  }),
);

const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const fits = (v, t) => (t === 'number' ? typeof v === 'number' : t === typeOf(v) || (t === 'number' && typeOf(v) === 'integer'));

export function check(schema, value, path = '$') {
  const errors = [];
  if (schema.type) {
    const types = [].concat(schema.type);
    if (!types.some(t => fits(value, t))) return [`${path}: expected ${types.join('|')}, got ${typeOf(value)}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: not one of ${schema.enum.join(', ')}`);
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: below ${schema.minimum}`);
  if (Array.isArray(value)) {
    if (schema.minItems && value.length < schema.minItems) errors.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.items) value.forEach((v, i) => errors.push(...check(schema.items, v, `${path}[${i}]`)));
  }
  if (typeOf(value) === 'object') {
    for (const k of schema.required ?? []) if (!(k in value)) errors.push(`${path}.${k}: missing`);
    for (const [k, s] of Object.entries(schema.properties ?? {})) if (k in value && value[k] !== undefined) errors.push(...check(s, value[k], `${path}.${k}`));
  }
  return errors;
}

export function assertValid(id, value) {
  const errors = check(SCHEMAS[id], value);
  if (errors.length) throw Object.assign(new Error(`invalid ${id}: ${errors.join('; ')}`), { errors });
  return value;
}
