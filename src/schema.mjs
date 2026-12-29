// A small JSON Schema checker, zero dependencies. Keywords: type, enum, const, required, properties,
// additionalProperties, minProperties, items, minItems, maxItems, minimum, maximum, exclusiveMinimum, minLength, maxLength, pattern, oneOf, anyOf, $ref, $defs.
// $ref takes another schema's $id ("lane"), a local pointer ("#/$defs/name") or both ("runbook#/$defs/name").
// Errors are { path, message }; path is "$" for the root, then ".field" and "[index]".
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'schemas');
export const SCHEMAS = Object.fromEntries(
  readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
    const s = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    return [s.$id, s];
  }),
);

const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const fits = (v, t) => (t === 'number' ? typeof v === 'number' : t === typeOf(v));
const show = v => (typeof v === 'string' ? v : JSON.stringify(v));

function resolveRef(ref, root) {
  const [id, pointer = ''] = ref.split('#');
  const base = id ? SCHEMAS[id] : root;
  const target = base && pointer.split('/').filter(Boolean).reduce((o, k) => o?.[k], base);
  if (!target) throw new Error(`unknown $ref ${ref}`);
  return { schema: target, root: base };
}

function walk(schema, value, path, root) {
  if (schema.$ref) {
    const r = resolveRef(schema.$ref, root);
    return walk(r.schema, value, path, r.root);
  }
  const errors = [];
  const add = message => errors.push({ path, message });
  if (schema.type) {
    const types = [].concat(schema.type);
    if (!types.some(t => fits(value, t))) return [{ path, message: `expected ${types.join('|')}, got ${typeOf(value)}` }];
  }
  if (schema.const !== undefined && value !== schema.const) add(`must be ${show(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) add(`not one of ${schema.enum.map(show).join(', ')}`);
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) add(`below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) add(`above ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) add(`not above ${schema.exclusiveMinimum}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) add(`shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) add(`longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) add(`does not match pattern ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) add(`fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) add(`more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => errors.push(...walk(schema.items, v, `${path}[${i}]`, root)));
  }
  if (typeOf(value) === 'object') {
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) add(`fewer than ${schema.minProperties} fields`);
    for (const k of schema.required ?? []) if (!(k in value)) errors.push({ path: `${path}.${k}`, message: 'missing' });
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (k in props) errors.push(...walk(props[k], v, `${path}.${k}`, root));
      else if (schema.additionalProperties === false) errors.push({ path: `${path}.${k}`, message: 'unknown field' });
      else if (typeof schema.additionalProperties === 'object') errors.push(...walk(schema.additionalProperties, v, `${path}.${k}`, root));
    }
  }
  if (schema.oneOf) errors.push(...oneOf(schema.oneOf, value, path, root));
  if (schema.anyOf) {
    const results = schema.anyOf.map(c => walk(c, value, path, root));
    // A choice of another type is no reading of this value: report the closest choice of its own type (a list of bad names is not "expected string").
    const own = results.filter(r => !(r.length === 1 && r[0].path === path && /^expected /.test(r[0].message)));
    if (!results.some(r => r.length === 0)) errors.push(...(own.length ? own : results).reduce((a, b) => (b.length < a.length ? b : a)));
  }
  return errors;
}

// When no choice passes, report the one the value meant: choices whose "const" fields (a step's kind) do not match are set aside first.
function oneOf(choices, value, path, root) {
  const results = choices.map(c => walk(c, value, path, root));
  const passed = results.filter(r => r.length === 0).length;
  if (passed === 1) return [];
  if (passed > 1) return [{ path, message: `matches ${passed} choices, expected exactly one` }];
  const constFail = (c, r) => r.some(e => Object.entries(c.$ref ? resolveRef(c.$ref, root).schema.properties ?? {} : c.properties ?? {})
    .some(([k, s]) => s.const !== undefined && e.path === `${path}.${k}`));
  const meant = results.filter((r, i) => !constFail(choices[i], r));
  if (meant.length === 0) return []; // the discriminator itself is wrong; its enum already says so
  return meant.reduce((a, b) => (b.length < a.length ? b : a));
}

export function validate(idOrSchema, value) {
  const schema = typeof idOrSchema === 'string' ? SCHEMAS[idOrSchema] : idOrSchema;
  if (!schema) throw new Error(`unknown schema ${idOrSchema}`);
  return walk(schema, value, '$', schema);
}

export function check(schema, value) {
  return validate(schema, value).map(e => `${e.path}: ${e.message}`);
}

export function assertValid(id, value) {
  const errors = validate(id, value);
  if (errors.length) throw Object.assign(new Error(`invalid ${id}: ${errors.map(e => `${e.path}: ${e.message}`).join('; ')}`), { errors });
  return value;
}

export function guessSchema(file, value) {
  if (basename(file) === 'outcome-factory.json') return 'config';
  const folder = basename(dirname(file));
  if (folder === 'runbooks' || Array.isArray(value?.steps)) return 'runbook';
  if (folder === 'workflows' || Array.isArray(value?.runbooks)) return 'workflow';
  return null;
}

export const formatErrors = (file, errors) => [file, ...errors.map(e => `  ${e.path}: ${e.message}`)].join('\n');

export function checkFile(file, id) {
  let value;
  try { value = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return { id, errors: [{ path: '$', message: `not JSON: ${e.message}` }] }; }
  id ??= guessSchema(file, value);
  if (!id || !SCHEMAS[id]) return { id, errors: [{ path: '$', message: `no schema; pass --schema ${Object.keys(SCHEMAS).join('|')}` }] };
  return { id, errors: validate(id, value) };
}
