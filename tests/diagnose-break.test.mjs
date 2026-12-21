// A breaking step is diagnosed from its run record before the owner is asked "Try again, or drop it?" (src/diagnose.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { holdReason, inNoStream } from '../src/router.mjs';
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

const engineOf = db => ({ runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } });
const fixesUnder = (db, o) => db.tickets().filter(t => t.parent === o && /^Fix the engine fault/.test(t.title ?? ''));

test('a run record like OSS-3042 files one engine fix under the outcome of the ticket that broke, and the ticket waits on it', async () => {
  const db = board();
  db.upsertTicket({ id: 'O-1', source: 'local', body: 'Goal\n\nDone when:\n- First\n- Second' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', parent: 'O-1', outcome: 'O-1', line: 2 });
  const engine = { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } };
  const run = `S-1#1`;
  assert.ok(db.startRun({ id: run, ticket: 'S-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  like3042(db, run);
  const res = await executeRun(db, run, engine);
  assert.equal(db.openQuestion('S-1'), null, 'no question');
  assert.equal(db.entries('S-1', 'question').length, 0);
  assert.equal(fixesOf(db).length, 0, 'nothing under the nit outcome');
  const [fix, ...more] = fixesUnder(db, 'O-1');
  assert.equal(more.length, 0, 'one fix ticket');
  assert.match(fix.title, /Fix the engine fault that stopped S-1: once-only:seen-build/);
  assert.match(fix.body, /seen-build send-back is given once/);
  assert.match(fix.body, /gave its screenshots 1 time earlier in this run/);
  assert.equal(fix.repo, 'engine', 'the repository stays filing.alarms.repo');
  assert.equal(fix.line, 2, "on the broken ticket's own line");
  assert.deepEqual(db.ticket('S-1').blockers, [fix.id], 'a plain ticket link');
  assert.deepEqual(db.ticket('O-1').blockers ?? [], [], 'no outcome link');
  assert.deepEqual(db.ticket('FIXES').blockers ?? [], []);
  assert.doesNotMatch(db.entries('S-1', 'note').at(-1).body.text, /whole outcome/);
  assert.equal(res.state, 'cancelled', JSON.stringify(res));
  assert.equal(db.run(run).end_reason, 'withdrawn', 'a withdrawal, not a stop');
  assert.notEqual(db.ticket('S-1').stage, 'stopped');

  // Inside one outcome an open fix of the same cause is reused.
  const run1b = start(db, 'S-1b', 'O-1');
  like3042(db, run1b);
  await executeRun(db, run1b, engine);
  assert.equal(fixesUnder(db, 'O-1').length, 1, 'the open fix ticket is reused inside its outcome');
  assert.deepEqual(db.ticket('S-1b').blockers, [fix.id]);

  // A second outcome with the same fault files a fix of its own, and neither outcome waits on the other.
  const run2 = start(db, 'S-2', 'O-2');
  like3042(db, run2);
  await executeRun(db, run2, engine);
  const [own] = fixesUnder(db, 'O-2');
  assert.ok(own && own.id !== fix.id, 'the second outcome has its own fix ticket');
  assert.deepEqual(db.ticket('S-2').blockers, [own.id]);
  assert.deepEqual(db.ticket('O-1').blockers ?? [], []);
  assert.deepEqual(db.ticket('O-2').blockers ?? [], []);
  assert.equal(db.openQuestion('S-2'), null);
});

test('a ticket inside the outcome that holds the fixes waits on the fix ticket itself', async () => {
  const db = board();
  const run = start(db, 'S-1', 'FIXES');
  like3042(db, run);
  await executeRun(db, run, engineOf(db));
  const fix = fixesOf(db).find(t => t.id !== 'S-1');
  assert.deepEqual(db.ticket('S-1').blockers, [fix.id]);
  assert.deepEqual(db.ticket('FIXES').blockers ?? [], []);
});

test('when the outcome itself breaks (its review), the fix goes under it and runs, and the outcome waits on it', async () => {
  const db = board();
  db.upsertTicket({ id: 'O-1', source: 'local', body: 'Goal\n\nDone when:\n- First' });
  const run = 'O-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'O-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  like3042(db, run);
  await executeRun(db, run, engineOf(db));
  const [fix] = fixesUnder(db, 'O-1');
  assert.ok(fix, 'filed under the outcome that broke');
  assert.deepEqual(db.ticket('O-1').blockers, [fix.id]);
  assert.equal(holdReason(db, db.ticket(fix.id)), null, 'its own child never holds the fix back');
  assert.match(holdReason(db, db.ticket('O-1')).text, /Blocked by/);
  assert.equal(db.openQuestion('O-1'), null);
});

test('a ticket under no open outcome files its fix under the fallback outcome, with a plain link', async () => {
  const db = board();
  db.upsertTicket({ id: 'L-1', source: 'local', title: 'L-1', job: 'build' });
  const run = 'L-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'L-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  like3042(db, run);
  await executeRun(db, run, engineOf(db));
  const [fix] = fixesOf(db);
  assert.deepEqual(db.ticket('L-1').blockers, [fix.id]);
  assert.equal(fix.repo, 'engine');
});

test('a fix whose wait would close a loop between outcomes links nothing and asks', async () => {
  const db = board();
  db.upsertTicket({ id: 'L-1', source: 'local', title: 'L-1', job: 'build' });
  db.upsertTicket({ id: 'FIXES', source: 'local', blockers: ['L-1'] });
  const run = 'L-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'L-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  like3042(db, run);
  await executeRun(db, run, engineOf(db));
  assert.deepEqual(db.ticket('L-1').blockers, []);
  assert.ok(db.entries('L-1', 'finding').some(f => /would wait on each other|would wait on itself/.test(f.body.error)));
  assert.notEqual(db.openQuestion('L-1'), null, 'the owner is asked');
});

test('the fix of a work stream filtered by repository is placed in the outcome\'s stream', async () => {
  const db = board();
  const lanes = [{ id: 'code', key: 'repo', values: ['app'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1, mode: 'live' }];
  db.upsertTicket({ id: 'O-1', source: 'local', repo: 'app', labels: ['stream:code', 'repo:app'] });
  const run = start(db, 'S-1', 'O-1');
  like3042(db, run);
  await executeRun(db, run, { ...engineOf(db), rules: { ...rules, lanes } });
  const [fix] = fixesUnder(db, 'O-1');
  assert.equal(fix.repo, 'engine');
  assert.equal(inNoStream(db, lanes, db.ticket(fix.id)), false, 'it runs in the outcome\'s stream');
  assert.deepEqual(db.ticket('S-1').blockers, [fix.id]);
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
  const [fix] = fixesUnder(db, 'O-1');
  assert.match(fix.body, /sent back once to rebase, and the branch still conflicts/);
  assert.deepEqual(db.ticket('C-1').blockers, [fix.id], 'the fix sits under its own outcome');
  assert.equal(fix.parent, 'O-1');
});

test('with no HOME configured, no engine fix is filed on the user\'s board: it asks', async () => {
  const db = board();
  const run = start(db, 'N-0');
  like3042(db, run);
  await executeRun(db, run, { runbooks: { build }, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } });
  assert.equal(fixesUnder(db, 'O-1').length, 0);
  assert.notEqual(db.openQuestion('N-0'), null);
});

test('with no outcome to file engine fixes in, an engine cause asks, with the cause named', async () => {
  const db = board();
  db.upsertTicket({ id: 'N-1', source: 'local', title: 'N-1', job: 'build' });
  const run = 'N-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'N-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  like3042(db, run);
  await executeRun(db, run, { runbooks: { build }, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } });
  assert.match(db.openQuestion('N-1').body.body, /Cause: The seen-build send-back is given once/);
});
