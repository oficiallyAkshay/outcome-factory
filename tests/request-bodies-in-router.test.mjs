import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { bodySpec, bodyFaults } from '../src/request-bodies.mjs';

const spec = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));

async function serve(opts = {}) {
  const srv = createApi(open(), opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

// One body the operation's schema refuses, built from the schema itself.
function badBody(schema, components) {
  const s = { ...schema };
  const resolve = x => (x.$ref ? x.$ref.split('/').slice(1).reduce((o, k) => o[k], { components }) : x);
  const root = resolve(s);
  if (root.oneOf) return { '': 1 };
  if (root.required?.length) return {};
  if (root.additionalProperties === false) return { not_a_field_of_this_body: 1 };
  const [name, prop] = Object.entries(root.properties ?? {}).find(([, p]) => p.type) ?? [];
  if (!name) return null;
  const t = [].concat(resolve(prop).type)[0];
  return { [name]: t === 'string' ? 12345 : 'x' };
}

test('a body the spec refuses answers 400 with the faults for every operation with a JSON requestBody', async () => {
  const { srv, base } = await serve();
  let n = 0;
  const skipped = [];
  try {
    for (const [path, ops] of Object.entries(spec.paths)) {
      if (!path.startsWith('/api/')) continue;
      for (const [method, op] of Object.entries(ops)) {
        const schema = op.requestBody?.content?.['application/json']?.schema;
        if (!schema) continue;
        const bad = badBody(schema, spec.components);
        if (!bad) { skipped.push(`${method} ${path}`); continue; }
        assert.ok(bodyFaults(bodySpec(method, path.replace(/\{(\w+)\}/g, ':$1')).schema, bad).length, `${method} ${path}: the made body is refused by the spec`);
        const url = `${base}${path.replace(/\{(\w+)\}/g, 'x')}`;
        const r = await fetch(url, { method: method.toUpperCase(), headers: { 'content-type': 'application/json' }, body: JSON.stringify(bad) });
        const b = await r.json();
        assert.equal(r.status, 400, `${method} ${path}: ${JSON.stringify(b)}`);
        assert.equal(b.code, 'bad_request', `${method} ${path}`);
        assert.match(b.error, /^body is invalid: /, `${method} ${path} is refused by the router`);
        assert.ok(Array.isArray(b.details) && b.details.length, `${method} ${path} names the faults`);
        n++;
      }
    }
  } finally { srv.close(); srv.closeAllConnections?.(); }
  assert.ok(n >= 40, `${n} operations checked`);
  assert.deepEqual(skipped, [], 'no operation is left without a bad body');
});

test('the spec and the server agree on PUT /api/config/models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-models-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ adapters: { agent: {} } }));
  const { srv, base } = await serve({ configFile: file });
  const put = b => fetch(`${base}/api/config/models`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const { schema } = bodySpec('PUT', '/api/config/models');
  try {
    for (const b of [{ build: 'my model' }, { build: '--x y' }, { build: '' }, { build: 5 }, { reviewer: 'opus' }, {}, { build: 'a'.repeat(101) }, { build: 'opus', check: 'a b' }]) {
      assert.ok(bodyFaults(schema, b).length, `the spec refuses ${JSON.stringify(b)}`);
      assert.equal((await put(b)).status, 400, `the server refuses ${JSON.stringify(b)}`);
    }
    for (const b of [{ build: 'opus' }, { review: null }, { default: 'claude-opus-4.1[1m]' }]) {
      assert.deepEqual(bodyFaults(schema, b), [], `the spec allows ${JSON.stringify(b)}`);
      assert.equal((await put(b)).status, 200, `the server allows ${JSON.stringify(b)}`);
    }
  } finally { srv.close(); srv.closeAllConnections?.(); }
});
