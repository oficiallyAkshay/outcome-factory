import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = p => readFileSync(join(root, p), 'utf8');

test('every command in bin/of.mjs has a reference page that shows it', () => {
  const src = read('bin/of.mjs');
  const block = src.slice(src.indexOf('const commands = {'));
  const names = [...block.matchAll(/^  (?:async )?([a-z]+)\(/gm)].map(m => m[1]).filter(n => n !== 'help');
  assert.ok(names.length > 15, 'the command list was found');
  const pages = readdirSync(join(root, 'docs/reference')).filter(f => f !== 'README.md').map(f => read(`docs/reference/${f}`));
  for (const n of names) assert.ok(pages.some(p => p.includes(`outcome-factory ${n}`)), `no reference page shows "outcome-factory ${n}"`);
  const index = read('docs/reference/README.md');
  for (const n of names.filter(n => n !== 'version')) assert.ok(index.includes(`(${n}.md)`), `the reference index does not link ${n}.md`);
});

test('the template README lists every top-level field of the config schema', () => {
  const props = Object.keys(JSON.parse(read('schemas/config.json')).properties);
  const readme = read('template/README.md');
  for (const p of props) assert.ok(readme.includes(`| \`${p}\` |`), `template/README.md has no row for config field ${p}`);
});

test('the template README lists every step field of the runbook schema and every agent config field', () => {
  const readme = read('template/README.md');
  const defs = JSON.parse(read('schemas/runbook.json')).$defs;
  const fields = new Set(defs.step.oneOf.flatMap(o => Object.keys(o.properties)));
  for (const f of fields) assert.ok(new RegExp(`\\| [^|\\n]*\`${f}\`[^|\\n]* \\|`).test(readme), `template/README.md has no row for runbook step field ${f}`);
  const agent = JSON.parse(read('schemas/config.json')).properties.adapters.properties.agent.properties;
  for (const f of ['args', 'output']) assert.ok(agent[f], `the config schema refuses agent.${f}`);
  for (const f of ['preset', 'cmd', 'args', 'output']) assert.ok(readme.includes(`| \`agent.${f}\``), `template/README.md has no row for agent.${f}`);
});

test('the docs list every error code the engine emits', () => {
  const emitted = new Set(['internal', 'error']);
  const table = read('src/http-error.mjs').match(/const CODES = \{([^}]*)\}/)[1];
  for (const m of table.matchAll(/'([a-z_]+)'/g)) emitted.add(m[1]);
  // router.mjs is skipped: its codes are hold reasons of a ticket, not API error codes.
  for (const f of readdirSync(join(root, 'src')).filter(f => f !== 'router.mjs'))  for (const m of read(`src/${f}`).matchAll(/code: '([a-z_]+)'/g)) emitted.add(m[1]);
  const spec = JSON.parse(read('docs/openapi.json')).components.schemas.Error.properties.code.description;
  for (const c of emitted) {
    assert.ok(read('docs/api.md').includes(`\`${c}\``), `docs/api.md does not list error code ${c}`);
    assert.ok(spec.includes(c), `openapi.json Error.code does not list ${c}`);
  }
});

test('the API doc names every route the token leaves open, and points to no missing Events section', () => {
  const api = read('docs/api.md');
  const line = api.split('\n').find(l => l.includes('Only `GET /api/version`'));
  assert.ok(line.includes('`GET /api/blobs/:hash`'), 'the Token section omits the open blob route');
  assert.ok(!api.includes('(see Events)') || /^#+ Events/m.test(api), 'api.md points to an Events section that does not exist');
});
