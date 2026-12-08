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

test('the README states auto-update is on by default and keeps outcome lanes in the migration table', () => {
  const readme = read('README.md');
  assert.ok(!/❌ updates itself/.test(readme), 'README says the engine does not update itself');
  assert.ok(/updates itself by default/.test(readme) && readme.includes('"auto": false'), 'README does not say auto-update is on and how to turn it off');
  assert.ok(!/\| `rank`, `min`, `outcomeMax`, `aging`, `outcomes` \| Dropped/.test(readme), 'README drops rank, min and outcomes for outcome lanes');
  assert.ok(/lists `outcomes`[^\n]*`rank` and `min`/.test(readme), 'README migration table does not keep rank and min for outcome lanes');
});
