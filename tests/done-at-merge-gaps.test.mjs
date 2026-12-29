// The gaps of "a ticket is done at its last merge": counts and looks that stay as they were, and the promises with no other test.
// The tickets, packages and repositories here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { holdReason, schedule } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { checkPlan } from '../src/filing-door.mjs';
import { startSetup } from '../src/npm-setup.mjs';
import { fileFollowUp } from '../src/follow-up.mjs';
import { noteFixMerged, checkHeld, freeKey, notePassesAll, fixesStayedGone, PASS_LOOK_MS } from '../src/fault-watch.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { local } from '../adapters/tracker/local.mjs';

const REC = { code: 'start-fail', step: 'build/merged', lastRun: { run: 'B-1#1', try: 0 }, place: { file: 'src/steps.mjs', function: 'x', line: 10 }, ticket: 'B-1', run: 'B-1#1', engine: true, version: '1.0.0' };

// The broken ticket B waits on the fix F; a clock we move and a fake hub that says which release holds the merge commit.
function board({ release = null } = {}) {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', title: 'Outcome' });
  db.upsertTicket({ id: 'F', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Fix the fault' });
  db.upsertTicket({ id: 'B', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Broken', blockers: ['F'] });
  db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-1:B-1#1:build/merged:start-fail', body: { id: 'F' } });
  db.addEntry({ ticket: 'B', kind: 'fault', key: 'fault:B-1#1:build/merged:0', body: { ...REC, ticket: 'B', fix: 'F' } });
  const hub = { mergeCommit: async () => 'abc123', files: async () => [], releaseOf: async () => release, startRelease: async () => { hub.started = (hub.started ?? 0) + 1; } };
  return { db, hub, merge: (more = {}) => noteFixMerged(db, 'F', { hub, pr: 7, ...more }), tick: ms => { t += ms; } };
}
const passRun = (b, id = 'B#2') => { b.db.startRun({ id, ticket: 'B', job: 'build' }); b.db.setStep(id, 'build/merged', 'done', {}); };

// A merged fix that the running engine holds, with one pass of its broken step.
async function counted() {
  const b = board({ release: '1.3.0' });
  await b.merge();
  b.db.setIntent('F', 'closed');
  assert.equal(await checkHeld(b.db, 'F', { hub: b.hub, holds: async () => false, version: '1.3.0' }), true);
  b.tick(PASS_LOOK_MS);
  passRun(b);
  assert.equal(notePassesAll(b.db, { version: '1.3.0' }), 1);
  b.tick(10);
  assert.equal(fixesStayedGone(b.db), 1);
  return b;
}
const again = (b, key, more) => b.db.addEntry({ ticket: 'B', kind: 'fault', key: `fault:${key}:build/merged:0`, body: { ...REC, ticket: 'B', run: key, ...more } });

test('a fault from a version before the release, or at another step, does not reset the count', async () => {
  const b = await counted();
  again(b, 'B#8', { version: '1.2.0' });
  assert.equal(fixesStayedGone(b.db), 1, 'an engine older than the release does not hold the fix');
  again(b, 'B#9', { version: '1.4.0', step: 'build/make' });
  assert.equal(fixesStayedGone(b.db), 1, 'another step is another fault');
});

test('the same fault at a moved line number on a new version resets the count', async () => {
  const b = await counted();
  again(b, 'B#9', { version: '1.4.0', place: { ...REC.place, line: 99 } });
  assert.equal(fixesStayedGone(b.db), 0);
});

test('passes are looked at once an hour, and a run already written is written once', async () => {
  const b = board();
  await b.merge({ foreign: true });
  b.tick(PASS_LOOK_MS);
  passRun(b);
  assert.equal(notePassesAll(b.db), 1);
  b.db.moveRun('B#2', ['running'], 'done');
  b.tick(10);
  passRun(b, 'B#3');
  assert.equal(notePassesAll(b.db), 0, 'no second look inside the hour, though a new run passed');
  b.tick(2 * PASS_LOOK_MS);
  assert.equal(notePassesAll(b.db), 1, 'the next look writes the new run only');
  b.tick(2 * PASS_LOOK_MS);
  assert.equal(notePassesAll(b.db), 0, 'both runs are written already');
  assert.equal(b.db.keyed('faultpass:F:').length, 2);
});

test('a release that already holds the merge: none is started', async () => {
  const b = board({ release: '1.3.0' });
  await b.merge();
  assert.equal(await checkHeld(b.db, 'F', { hub: b.hub, holds: async () => false, version: '1.2.0' }), false);
  assert.equal(b.hub.started ?? 0, 0);
});

test('parseResult keeps a given faultTest and accepts a null one', () => {
  const faultTest = { file: 'tests/x.test.mjs', name: 'it fails' };
  assert.deepEqual(parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'Built.', faultTest })}`).faultTest, faultTest);
  const none = parseResult('RESULT: {"status":"done","result":"Built.","faultTest":null}');
  assert.equal(none.result, 'Built.');
  assert.equal(none.faultTest, undefined);
});

test('a merged fix with a pass that the engine does not hold counts nothing, open or done', async () => {
  const b = board();
  await b.merge();
  b.db.addEntry({ ticket: 'F', kind: 'note', key: 'faultpass:F:r', body: { text: 'p', read: { at: b.db.now() } } });
  assert.equal(fixesStayedGone(b.db), 0, 'not yet closed');
  b.db.setIntent('F', 'closed');
  assert.equal(fixesStayedGone(b.db), 0, 'closed, not held');
});

test('a restart with a note on a done ticket files one linked ticket for each event key', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D-1', source: 'local', job: 'build', title: 'Load it' });
  db.setIntent('D-1', 'closed');
  const adapters = { tracker: local({ db }) };
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, paused: true, adapters });
  const pass = async () => { await c.tick(); await c.settle(); };
  const restart = () => db.addEvent({ key: 'r1', source: 'ui', type: 'restart', ticket: 'D-1', payload: { note: 'The live load is not done.' } });
  restart();
  await pass();
  restart();
  await pass();
  assert.equal(db.pendingEvents().length, 0);
  assert.equal(db.ticket('D-1').stage, 'done');
  const made = db.tickets().filter(t => t.id !== 'D-1');
  assert.equal(made.length, 1);
  assert.match(made[0].body, /Follows D-1[\s\S]*live load/);
  assert.equal(await fileFollowUp(db, adapters, 'D-1', { key: 'restart:r1', text: 'The live load is not done.' }), made[0].id, 'the event key names the filing');
});

test('starting a put-off npm setup on a ticket that is already done files a new ticket with the setup instruction', async () => {
  const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
  const npm = { package: 'acme-widgets', repo: 'acme/widgets', workflow: 'release.yml', environment: '' };
  const files = { '.github/workflows/release.yml': 'name: release', 'package.json': JSON.stringify({ name: 'acme-widgets' }) };
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Release it', job: 'build', repo: 'widgets' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  const tracker = local({ db });
  const blocked = Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text: 'Can the release publish to npm?', choices: [], suggestion: 'Ask', evidence: ['the checks passed'], files: [], lost: [], npm } });
  await executeRun(db, 'T-1#1', { runbooks: { build }, rules: { classes: ['accounts', 'other'], cards: { npm: true } }, adapters: { tracker, agent: { run: async () => { throw blocked; } },
    githubFor: () => ({ slug: 'acme/widgets', fileText: async p => files[p] ?? null }), npm: { registry: async () => ({ found: false }) } } });
  assert.ok(answer(db, 'T-1', { round: 1, choice: 'Not now' }));
  db.moveRun('T-1#1', ['waiting', 'queued', 'running'], 'done');
  db.setIntent('T-1', 'closed');
  assert.equal(db.ticket('T-1').stage, 'done');
  const opened = await startSetup(db, 'acme-widgets', { adapters: { tracker } });
  assert.equal(opened.length, 1);
  assert.notEqual(opened[0], 'T-1');
  assert.equal(db.ticket('T-1').stage, 'done', 'the old ticket stays done');
  assert.match(db.ticket(opened[0]).body, /Follows T-1/);
  assert.ok(db.entries(opened[0], 'instruction').some(x => /started the npm setup for acme-widgets/.test(x.body.text)));
});

test('an owed order filed again after a crash before the marking files one ticket', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', title: 'Outcome' });
  db.upsertTicket({ id: 'A-1', source: 'local', job: 'build', intent: 'open', parent: 'O', title: 'Add a sum' });
  const adapters = { tracker: local({ db }) };
  const file = () => fileFollowUp(db, adapters, 'A-1', { key: 'owed:A-1:1', text: 'add the field price' });
  const first = await file();
  assert.equal(await file(), first);
  assert.equal(db.tickets().filter(t => !['O', 'A-1'].includes(t.id)).length, 1);
});

test('the ticket list of a review gives a plain result when the only output is the landing one and a pull request merged', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', intent: 'open', title: 'Outcome' });
  db.upsertTicket({ id: 'A-1', source: 'local', job: 'build', intent: 'open', parent: 'G', title: 'Add a sum' });
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
  db.setStep('A-1#1', 'build/make', 'done', { status: 'done', result: 'the checks still run', landing: true });
  db.setPr('A-1#1', 7);
  db.moveRun('A-1#1', ['running'], 'done');
  db.setIntent('A-1', 'closed');
  const kids = builtins({}).code['outcome.children']({ db, ticket: db.ticket('G') });
  assert.equal(kids.find(k => k.id === 'A-1').result, 'Pull request 7 merged. The build gave no result of its own.');
});

test('the filing door and the planner hold what waits on a done fix at 0, as the router does', async () => {
  const b = board();
  await b.merge();
  b.db.setIntent('F', 'closed');
  const L = layoutOf([{ id: 'main', catchAll: true, slots: 3 }], 3, []);
  const blockerFaults = () => checkPlan(b.db, { into: 'O', tickets: [{ key: 'next', title: 'Next', body: 'b', blockers: ['F'] }] }).faults.filter(f => f.rule === 'blocker');
  const picked = () => schedule(b.db, L).map(p => p.ticket.id);
  assert.deepEqual(holdReason(b.db, b.db.ticket('B'))?.open, ['F']);
  assert.deepEqual(blockerFaults(), [], 'the fix is a blocker a plan may name');
  assert.ok(!picked().includes('B'), 'the planner holds B');
  assert.equal(await checkHeld(b.db, 'F', { hub: b.hub, holds: async () => true }), true);
  assert.equal(blockerFaults().length, 1, 'a free done fix is no open ticket');
  assert.ok(picked().includes('B'), 'and B is planned');
});

test('one tick of the controller looks at a merged fix with the hub of its own ticket', async () => {
  const b = board({ release: '0.0.1' });
  await b.merge();
  b.db.setIntent('F', 'closed');
  assert.equal(b.db.kv(freeKey('F')), '0');
  const asked = [];
  const c = createController(b.db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, adapters: { githubFor: t => { asked.push(t.id); return b.hub; } } });
  await c.tick();
  await c.settle();
  assert.ok(asked.includes('F'), `asked for ${asked.join(', ')}`);
  assert.equal(b.db.kv(freeKey('F')), '1');
});
