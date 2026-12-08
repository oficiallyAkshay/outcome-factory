import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

test('the docs state the kernel rules of claims, event retries, step guards and end reasons', () => {
  const api = read('docs/api.md'), log = read('docs/changelog.md');
  assert.ok(/5 s, 30 s, 2 min and 10 min/.test(api), 'api.md has no event retry schedule');
  assert.ok(/marked handled/.test(api) && /`finding` entry/.test(api), 'api.md does not say a dead event is marked handled and recorded');
  assert.ok(/`epoch`/.test(api) && /`end_reason`/.test(api) && /`keep_open`/.test(api) && /`withdrawn`/.test(api), 'api.md misses epoch or end_reason');
  assert.ok(/steps_run_open/.test(log) && /dead-letter/.test(log) && /epoch/.test(log) && /end_reason/.test(log), 'the changelog misses a kernel rule');
  assert.ok(!/a failed event is logged and the tick carries on/.test(log), 'the 0.3.0 line on failed events is stale');
});

test('the docs list every error code the engine emits, and the README size matches site/facts.json', () => {
  const emitted = new Set(['internal', 'error']);
  const table = read('src/integrations.mjs').match(/const CODES = \{([^}]*)\}/)[1];
  for (const m of table.matchAll(/'([a-z_]+)'/g)) emitted.add(m[1]);
  // router.mjs is skipped: its codes are hold reasons of a ticket, not API error codes.
  for (const f of readdirSync(join(root, 'src')).filter(f => f !== 'router.mjs'))  for (const m of read(`src/${f}`).matchAll(/code: '([a-z_]+)'/g)) emitted.add(m[1]);
  const spec = JSON.parse(read('docs/openapi.json')).components.schemas.Error.properties.code.description;
  for (const c of emitted) {
    assert.ok(read('docs/api.md').includes(`\`${c}\``), `docs/api.md does not list error code ${c}`);
    assert.ok(spec.includes(c), `openapi.json Error.code does not list ${c}`);
  }
  const facts = JSON.parse(read('site/facts.json'));
  const m = read('README.md').match(/About ([\d,]+) lines in (\d+) files/);
  assert.equal(Number(m[2]), facts.files, 'README file count differs from site/facts.json');
  assert.ok(Math.abs(Number(m[1].replace(',', '')) - facts.lines) <= 100, 'README line count is not within 100 of site/facts.json');
  // The size claims are checked against the code itself, not against each other.
  const files = execFileSync('git', ['ls-files', 'src', 'bin', 'adapters'], { cwd: root, encoding: 'utf8' }).split('\n').filter(f => f.endsWith('.mjs'));
  const lines = files.reduce((s, f) => s + read(f).split('\n').length - 1, 0);
  assert.equal(facts.files, files.length, `site/facts.json lists ${facts.files} files, the code has ${files.length}: run node site/facts.mjs`);
  assert.ok(Math.abs(facts.lines - lines) <= 100, `site/facts.json says ${facts.lines} lines, the code has ${lines}: run node site/facts.mjs`);
  assert.ok(Math.abs(Number(m[1].replace(',', '')) - lines) <= 200, `README says ${m[1]} lines, the code has ${lines}`);
});

test('the API doc names every route the token leaves open, and points to no missing Events section', () => {
  const api = read('docs/api.md');
  const line = api.split('\n').find(l => l.includes('Only `GET /api/version`'));
  assert.ok(line.includes('`GET /api/blobs/:hash`'), 'the Token section omits the open blob route');
  assert.ok(!api.includes('(see Events)') || /^#+ Events/m.test(api), 'api.md points to an Events section that does not exist');
});

test('the docs state the cutover gate the same way, and the changelog migration numbers match db.mjs', () => {
  for (const f of ['template/README.md', 'docs/changelog.md', 'docs/api.md', 'docs/reference/compare.md'])
    assert.ok(/force/.test(read(f)) && /no (`incumbent` |incumbent )file/.test(read(f)), `${f} does not say that going live with no incumbent file needs force`);
  assert.ok(!/With `incumbent` set, a lane goes live only/.test(read('template/README.md')), 'README ties the gate to an incumbent being set');
  const db = read('src/db.mjs'), log = read('docs/changelog.md');
  const first = new Map([...db.matchAll(/^  \/\/ (\d+): ([^\n]*)/gm)].map(m => [Number(m[1]), m[2].toLowerCase()]));
  for (const [, n] of log.matchAll(/migrations? (\d+)/g)) assert.ok(first.has(Number(n)), `the changelog names migration ${n}, which db.mjs does not have`);
  for (const [re, n] of [[/`end_reason` \(migration (\d+)\)/, 21], [/lesson store in the kernel \(schema migration (\d+)/, 16], [/`epoch` \(schema migration (\d+)\)/, 23]])
    assert.equal(Number(log.match(re)?.[1]), n, `the changelog number for ${re} is not ${n}`);
  assert.ok(/why a run ended/.test(first.get(21)) && /lessons/.test(first.get(16)), 'db.mjs migration comments moved: update this test');
  assert.ok(/migrations 26 to 28/.test(log), 'the changelog has no line for migrations 26 to 28');
});
