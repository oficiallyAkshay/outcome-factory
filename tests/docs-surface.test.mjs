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

test('the docs name no wave line the router cannot produce', () => {
  for (const f of ['docs/api.md', 'docs/changelog.md']) assert.ok(!/Wave \d+ in/.test(read(f)), `${f} shows a wave line`);
  assert.ok(!/minimum, maximum and rank/.test(read('docs/reference/lanes.md')), 'lanes.md names the old lane fields');
});

test('the docs list every error code the engine emits, and the README size matches site/facts.json', () => {
  const emitted = new Set(['internal', 'error']);
  const table = read('src/integrations.mjs').match(/const CODES = \{([^}]*)\}/)[1];
  for (const m of table.matchAll(/'([a-z_]+)'/g)) emitted.add(m[1]);
  for (const f of readdirSync(join(root, 'src'))) for (const m of read(`src/${f}`).matchAll(/code: '([a-z_]+)'/g)) emitted.add(m[1]);
  const spec = JSON.parse(read('docs/openapi.json')).components.schemas.Error.properties.code.description;
  for (const c of emitted) {
    assert.ok(read('docs/api.md').includes(`\`${c}\``), `docs/api.md does not list error code ${c}`);
    assert.ok(spec.includes(c), `openapi.json Error.code does not list ${c}`);
  }
  const facts = JSON.parse(read('site/facts.json'));
  const m = read('README.md').match(/About ([\d,]+) lines in (\d+) files/);
  assert.equal(Number(m[2]), facts.files, 'README file count differs from site/facts.json');
  assert.ok(Math.abs(Number(m[1].replace(',', '')) - facts.lines) <= 100, 'README line count is not within 100 of site/facts.json');
});
