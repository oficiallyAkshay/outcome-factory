// The design job on boards and tickets it did not start on: an older runbook, a run with no yes, a stream that does not take the job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { createController } from '../src/controller.mjs';
import { routable } from '../src/look-route.mjs';
import { local } from '../adapters/tracker/local.mjs';

const TPL = join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'runbooks');
const read = f => JSON.parse(readFileSync(join(TPL, f), 'utf8'));
const DESIGN = read('design.json'), BUILD = read('build.json');
// The design runbook as it shipped before the built page was checked: no build, match or matched step.
const OLD = { ...DESIGN, steps: DESIGN.steps.filter(s => !['build', 'check', 'match', 'matched', 'deployed'].includes(s.id)).map(s => (s.id === 'land' ? { ...s, session: 'ask' } : s)) };
const PAGE = { title: 'Change the board page', body: 'Make the header of the page quieter.' };

function board(runbooks) {
  const dir = mkdtempSync(join(tmpdir(), 'of-older-'));
  mkdirSync(join(dir, 'runbooks'));
  writeFileSync(join(dir, 'engine.json'), '{}');
  for (const [name, rb] of Object.entries(runbooks)) writeFileSync(join(dir, 'runbooks', `${name}.json`), JSON.stringify(rb));
  return dir;
}

test('a board with its own older design.json runs the engine copy, and its file is left alone', () => {
  const dir = board({ build: BUILD, design: OLD });
  const cfg = loadConfig(join(dir, 'engine.json'));
  const ids = cfg.runbooks.design.steps.map(s => s.id);
  assert.ok(['build', 'match', 'matched', 'land'].every(id => ids.includes(id)), ids.join());
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'runbooks', 'design.json'), 'utf8')), OLD);
});

test('the engine copy of the design runbook has the build job\'s quick check and deploy wait', () => {
  const build = { ...BUILD, steps: BUILD.steps.map(s => (s.id === 'check' ? { ...s, command: 'npm run lint' } : s)) };
  const steps = loadConfig(join(board({ build }), 'engine.json')).runbooks.design.steps;
  const ids = steps.map(s => s.id);
  assert.equal(steps.find(s => s.run === 'repo.check')?.command, 'npm run lint');
  assert.ok(ids.indexOf('build') < ids.indexOf('check') && ids.indexOf('check') < ids.indexOf('match'));
  assert.ok(ids.indexOf('landed') < ids.indexOf('deployed') && steps.find(s => s.id === 'deployed')?.until === 'github.deploy.done');
});

// A design run whose agent ends every step done. `ask`: what its ask step returns.
function world({ roles = [], ask = {}, runbook = DESIGN, runbooks, note } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'design', intent: 'open', roles, ...PAGE });
  db.startRun({ id: 'P#1', ticket: 'P', job: 'design' });
  if (note) db.addEntry({ ticket: 'P', kind: 'instruction', key: 'n:P:1', body: { note } });
  const seen = [];
  const agent = { complete: async () => 'GO', run: async ({ step }) => {
    seen.push(step.id);
    return { status: 'done', result: 'The header is quieter on the board page.', ...(step.id === 'ask' && ask),
      ...(step.id === 'match' && { design: { pass: true, reviewed: ['a.png'] } }) };
  } };
  const adapters = { agent, tracker: local({ db }) };
  const code = { ...builtins(adapters).code, 'github.unlanded': () => true, 'design.seal': () => ({ pass: true }), 'repo.check': () => 'ok', 'tracker.comment': () => null };
  const waits = { 'github.pr.merged': async () => true, 'github.deploy.done': async () => true };
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await runJob(db, { run: 'P#1', runbook, runbooks, ticket: db.ticket('P'), adapters, code, waits }); if (r.state !== 'waiting' || db.openQuestion('P')) break; } return r; };
  return { db, go, seen };
}

test('a stored run of the older runbook goes on with the new one: build and match run', async () => {
  const { go, seen } = world({ runbook: OLD, runbooks: { design: DESIGN }, note: 'the quiet header is approved, build it', ask: { design: { pick: 'quiet header is approved' } } });
  assert.equal((await go()).state, 'done');
  assert.ok(seen.includes('build') && seen.includes('match') && seen.includes('land'), seen.join());
});

for (const roles of [[], ['owner-review']]) test(`an agent that ends ask done with no yes is sent back once, then the merge is asked (roles ${roles.join() || 'none'})`, async () => {
  const { db, go, seen } = world({ roles });
  await go();
  assert.equal(seen.filter(s => s === 'ask').length, 2);
  assert.equal(db.openQuestion('P')?.body.text, 'This change is for your look. Merge it?');
  assert.ok(!seen.includes('land'), seen.join());
});

test('words the owner never wrote are no yes', async () => {
  const { db, go, seen } = world({ note: 'make the header quieter', ask: { design: { pick: 'approve the quiet header' } } });
  await go();
  assert.ok(db.openQuestion('P') && !seen.includes('land'));
});

test('words of the owner that the agent quotes are the one approval: nothing is asked again', async () => {
  const { db, go, seen } = world({ note: 'The quiet header is approved, build it.', ask: { design: { pick: 'quiet header is approved' } } });
  assert.equal((await go()).state, 'done');
  assert.equal(seen.filter(s => s === 'ask').length, 1);
  assert.equal(db.openQuestion('P'), null);
  assert.ok(seen.includes('land'));
});

const LANES = [{ id: 'l', catchAll: true, slots: 0, jobs: ['build'] }];
function routed(lanes) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'build', intent: 'open', ...PAGE });
  db.startRun({ id: 'P#1', ticket: 'P', job: 'build' });
  const adapters = { tracker: local({ db }), agent: { complete: async () => '{"look":true,"why":"it changes the header"}', run: async () => ({ status: 'done', result: 'ok' }) } };
  const go = () => runJob(db, { run: 'P#1', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] }, ticket: db.ticket('P'), adapters, designJob: 'design', layout: layoutOf(lanes, 2, []) });
  return { db, adapters, go };
}

test('a stream that lists its jobs without design keeps the ticket on build and says why', async () => {
  const { db, adapters, go } = routed(LANES);
  assert.equal((await go()).state, 'done');
  assert.equal(db.ticket('P').job, 'build');
  assert.ok(db.entries('P', 'note').some(e => /no work stream or pool.*design/.test(e.body.text)));
  db.moveRun('P#1', ['running'], 'done');
  const c = createController(db, { lanes: LANES, slots: 0, runbooks: { build: BUILD, design: DESIGN }, ...builtins(adapters), adapters });
  db.upsertTicket({ id: 'Q', source: 's', job: 'build', intent: 'open' });
  db.kvJson('look-route:Q', { look: true });
  db.addEvent({ key: 'u1', source: 's', type: 'ticket.upsert', ticket: 'Q', payload: { id: 'Q', source: 's', job: 'build', intent: 'open', ...PAGE } });
  await c.tick();
  assert.equal(db.ticket('Q').job, 'build');
});

test('words that only read like a page do not ask the model', () => {
  for (const title of ['Fix the landing retry', 'Add a database view']) assert.equal(routable({ title, body: '' }), false, title);
  for (const title of ['Fix the landing page', 'Add a view to the dashboard']) assert.equal(routable({ title, body: '' }), true, title);
});
