// A breaking step is diagnosed from its run record before the owner is asked "Try again, or drop it?" (src/diagnose.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] };
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };

function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  db.upsertTicket({ id: 'O-2', source: 'local', title: 'Another outcome', job: 'review' });
  return db;
}
function start(db, id, parent = 'O-1') {
  db.upsertTicket({ id, source: 'local', title: id, job: 'build', parent, outcome: parent });
  const run = `${id}#1`;
  assert.ok(db.startRun({ id: run, ticket: id, job: 'build', runbook: bundleOf({ build }, 'build') }));
  return run;
}
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
const fixesOf = db => db.tickets().filter(t => t.parent === 'FIXES');

// OSS-3042: the build gave its screenshots after the once-only send-back, a CI redo ran it again, and the redo ended without them.
function like3042(db, run) {
  db.addEntry({ ticket: run.split('#')[0], kind: 'instruction', key: `seen-build:${run}:build/make`, body: { text: 'Your build changes something the owner can see, and your RESULT has no screenshots.' } });
  db.recordInputs(run, 'make', { screens: JSON.stringify({ screens: [{ label: 'Settings', image: 'a.png' }], mock: [] }) });
  db.addEntry({ ticket: run.split('#')[0], kind: 'instruction', key: `redo:${run}:build/merged:1`, body: { text: 'The pull request\'s checks failed. These tests failed in CI: "every changeset has front matter".' } });
}
const lacks = () => Object.assign(new Error('blocked: the build changes something the owner sees and ended without images after it was sent back once'), { kind: 'fatal', shape: true });

test('a run record like OSS-3042 files one engine fix ticket, the ticket waits on it, and no question is posted', async () => {
  const db = board();
  const tracker = local({ db });
  const engine = { runbooks: { build }, rules, adapters: { tracker, agent: { run: async () => { throw lacks(); } } } };
  const run = start(db, 'S-1');
  like3042(db, run);
  const res = await executeRun(db, run, engine);
  assert.equal(db.openQuestion('S-1'), null, 'no question');
  assert.equal(db.entries('S-1', 'question').length, 0);
  const [fix, ...more] = fixesOf(db);
  assert.equal(more.length, 0, 'one fix ticket');
  assert.match(fix.title, /Fix the engine fault that stopped S-1: once-only:seen-build/);
  assert.match(fix.body, /seen-build send-back is given once/);
  assert.match(fix.body, /gave its screenshots 1 time earlier in this run/);
  assert.equal(fix.repo, 'engine');
  // The fix sits under another outcome: the two outcomes are linked, not the two tickets (owner, 2026-12-20).
  assert.deepEqual(db.ticket('S-1').blockers, [], 'no link from the ticket to a fix of another outcome');
  assert.deepEqual(db.ticket('O-1').blockers, ['FIXES'], 'its whole outcome waits on the outcome that holds the fix');
  assert.match(db.entries('S-1', 'note').at(-1).body.text, /the whole outcome O-1 waits on FIXES/);
  assert.equal(res.state, 'cancelled', JSON.stringify(res));
  assert.equal(db.run(run).end_reason, 'withdrawn', 'a withdrawal, not a stop');
  assert.notEqual(db.ticket('S-1').stage, 'stopped');

  // The same cause on a ticket of another outcome reuses the fix ticket, and that outcome waits on the one that holds it too.
  const run2 = start(db, 'S-2', 'O-2');
  like3042(db, run2);
  await executeRun(db, run2, engine);
  assert.equal(fixesOf(db).length, 1, 'the open fix ticket is reused');
  assert.deepEqual(db.ticket('S-2').blockers, []);
  assert.deepEqual(db.ticket('O-2').blockers, ['FIXES'], 'each outcome the shared fix serves waits');
  assert.equal(db.openQuestion('S-2'), null);
});

test('a ticket inside the outcome that holds the fixes waits on the fix ticket itself', async () => {
  const db = board();
  const engine = { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } };
  const run = start(db, 'S-1', 'FIXES');
  like3042(db, run);
  await executeRun(db, run, engine);
  const fix = fixesOf(db).find(t => t.id !== 'S-1');
  assert.deepEqual(db.ticket('S-1').blockers, [fix.id]);
  assert.deepEqual(db.ticket('FIXES').blockers ?? [], []);
});

test('a fix whose outcome link would close a loop between outcomes links nothing and asks', async () => {
  const db = board();
  db.upsertTicket({ id: 'FIXES', source: 'local', blockers: ['O-1'] });
  const engine = { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } };
  const run = start(db, 'S-1');
  like3042(db, run);
  await executeRun(db, run, engine);
  assert.deepEqual(db.ticket('O-1').blockers ?? [], []);
  assert.deepEqual(db.ticket('S-1').blockers, []);
  assert.ok(db.entries('S-1', 'finding').some(f => /would wait on each other/.test(f.body.error)));
  assert.notEqual(db.openQuestion('S-1'), null, 'the owner is asked');
});

test('the same fault with no redo after its send-back is no engine cause: it asks as before', async () => {
  const db = board();
  const run = start(db, 'S-3');
  db.addEntry({ ticket: 'S-3', kind: 'instruction', key: `seen-build:${run}:build/make`, body: { text: 'no screenshots' } });
  await executeRun(db, run, { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } });
  assert.equal(fixesOf(db).length, 0);
  assert.match(db.openQuestion('S-3').body.text, /keeps breaking/);
});

test('a cause in the owner classes still posts the question, with the cause named', async () => {
  const db = board();
  const run = start(db, 'M-1');
  const agent = { run: async () => { throw Object.assign(new Error('the card was declined'), { kind: 'fatal', class: 'money' }); } };
  await executeRun(db, run, { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent } });
  const q = db.openQuestion('M-1').body;
  assert.match(q.text, /keeps breaking: the card was declined/);
  assert.match(q.body, /Cause: This is in the money class, which only you decide/);
  assert.match(q.evidence[0], /^Cause: .*money class/);
  assert.equal(fixesOf(db).length, 0, 'nothing filed');
});

test('a branch that cannot update for conflicts goes back to the build to rebase once, then files an engine fix', async () => {
  const db = board();
  const run = start(db, 'C-1');
  const told = [];
  const agent = { run: async ({ instructions }) => { told.push(instructions); return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { throw Object.assign(new Error('gh exited 1: X Cannot update PR branch due to conflicts'), { kind: 'fatal' }); } };
  const engine = { runbooks: { build }, rules, waits, adapters: { tracker: local({ db }), agent } };
  const first = await executeRun(db, run, engine);
  assert.equal(first.redo, 'make', JSON.stringify(first));
  assert.equal(db.openQuestion('C-1'), null);
  again(db, run);
  await executeRun(db, run, engine);
  assert.ok(told.at(-1).some(i => /Cause: The pull request branch cannot be brought up to date.*rebase this branch on origin\/main/s.test(i)), 'the build is told the cause and the rebase');
  assert.equal(db.openQuestion('C-1'), null, 'no question');
  const [fix] = fixesOf(db);
  assert.match(fix.body, /sent back once to rebase, and the branch still conflicts/);
  assert.deepEqual(db.ticket('C-1').blockers, [], 'the fix sits under another outcome');
  assert.deepEqual(db.ticket('O-1').blockers, ['FIXES']);
});

test('with no outcome to file engine fixes in, an engine cause asks, with the cause named', async () => {
  const db = board();
  const run = start(db, 'N-1');
  like3042(db, run);
  await executeRun(db, run, { runbooks: { build }, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } });
  assert.match(db.openQuestion('N-1').body.body, /Cause: The seen-build send-back is given once/);
});
