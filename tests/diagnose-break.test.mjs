// A breaking step is diagnosed from its run record before the owner is asked "Try again, or drop it?" (src/diagnose.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { holdReason, inNoStream, explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { settledMergeKey } from '../src/diagnose.mjs';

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
const stuck = (db, t) => db.alarms().filter(a => a.key.startsWith(`engine:stuck:${t}:`));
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
  assert.equal(db.run(run).withdrawn_by, 'fix');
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

test('a fix whose wait would close a loop between outcomes links nothing and holds the step with an alarm, no question', async () => {
  const db = board();
  db.upsertTicket({ id: 'L-1', source: 'local', title: 'L-1', job: 'build' });
  db.upsertTicket({ id: 'FIXES', source: 'local', blockers: ['L-1'] });
  const run = 'L-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'L-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  like3042(db, run);
  await executeRun(db, run, engineOf(db));
  assert.deepEqual(db.ticket('L-1').blockers, []);
  assert.ok(db.entries('L-1', 'finding').some(f => /would wait on each other|would wait on itself/.test(f.body.error)));
  assert.equal(db.openQuestion('L-1'), null, 'no question');
  assert.equal(stuck(db, 'L-1').length, 1, 'one alarm names the ticket and step');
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

test('the same fault with no redo after its send-back is no engine cause: the agent\'s own wrong answer is held with an alarm, no question and no reruns', async () => {
  const db = board();
  const run = start(db, 'S-3');
  db.addEntry({ ticket: 'S-3', kind: 'instruction', key: `seen-build:${run}:build/make`, body: { text: 'no screenshots' } });
  const res = await executeRun(db, run, { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } });
  assert.notEqual(res.kind, 'retry');
  assert.equal(fixesOf(db).length, 0);
  assert.equal(db.openQuestion('S-3'), null, 'no question');
  assert.equal(stuck(db, 'S-3').length, 1);
});

// Break the run until it stops running its step again: { retries, res, waits } (the waits before each rerun, in ms).
async function breakOut(db, run, engine) {
  let res, retries = 0;
  const waits = [];
  for (let i = 0; i < 10; i++) {
    if (i) again(db, run);
    const at = db.now();
    res = await executeRun(db, run, engine);
    if (res.kind !== 'retry') break;
    retries++;
    waits.push(res.retryAt - at);
  }
  return { retries, res, waits };
}
const unknown = () => Object.assign(new Error('the agent process ended with no reply'), { kind: 'fatal' });

test('a step that breaks with no cause found runs again 3 times with no question, then one fix stands under its outcome and the ticket waits on it', async () => {
  const db = board();
  db.upsertTicket({ id: 'O-1', source: 'local', body: 'Goal\n\nDone when:\n- First\n- Second' });
  db.upsertTicket({ id: 'U-1', source: 'local', title: 'U-1', job: 'build', parent: 'O-1', outcome: 'O-1', line: 2 });
  const run = 'U-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'U-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  let ran = 0;
  const engine = { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { ran++; throw unknown(); } } } };
  // The first break: the step waits to run again, with no question, and the card says so.
  const first = await executeRun(db, run, engine);
  assert.equal(first.kind, 'retry', JSON.stringify(first));
  assert.equal(db.run(run).state, 'waiting');
  assert.equal(db.openQuestion('U-1'), null);
  assert.match(explainer(db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }]))(db.ticket('U-1')), /runs its step again after a fault with no cause found \(try 1\): the agent process ended/);
  again(db, run);
  const { retries, res, waits } = await breakOut(db, run, engine);
  assert.equal(retries + 1, 3, 'three reruns in all');
  assert.ok(waits[0] > first.retryAt - db.now() - 1000 && waits[1] > waits[0], `each wait is longer: ${waits}`);
  assert.equal(ran, 4, 'the step ran once and then 3 times again');
  assert.equal(db.entries('U-1', 'question').length, 0, 'no question is posted');
  const [fix, ...more] = fixesUnder(db, 'O-1');
  assert.equal(more.length, 0, 'one fix ticket');
  assert.match(fix.title, /Fix the engine fault that stopped U-1: unknown/);
  assert.match(fix.body, /broke 4 times and its run record shows no cause/);
  assert.match(fix.body, /Last error: the agent process ended with no reply/, 'the cause carries the last error, so an alarm built from it is not blind');
  assert.equal(fix.line, 2);
  assert.deepEqual(db.ticket('U-1').blockers, [fix.id], 'the ticket waits on the fix');
  assert.equal(res.state, 'cancelled');
  assert.equal(db.run(run).end_reason, 'withdrawn');
  assert.equal(fixesOf(db).length, 0, 'nothing under the fallback outcome');
});

test('an agent that could not finish retries then files one fix; a screen stop he answered Stop asks; no place to file holds with an alarm', async () => {
  const db = board();
  const go = async (id, error, engineRules = rules) => {
    const run = start(db, id);
    return breakOut(db, run, { runbooks: { build }, rules: engineRules, adapters: { tracker: local({ db }), agent: { run: async () => { throw error(); } } } });
  };
  const a1 = await go('A-1', () => Object.assign(new Error('agent failed: no endpoint'), { kind: 'fatal', failed: { reason: 'no endpoint', tried: 'v1', suggestion: 'use export' } }));
  assert.equal(a1.retries, 3, 'the agent\'s own failed runs again 3 times');
  assert.equal(db.openQuestion('A-1'), null, 'no question');
  const fix = fixesUnder(db, 'O-1').length, unfinished = db.tickets().filter(t => t.parent === 'O-1' && t.title === 'Unblock A-1: its step could not finish');
  assert.equal(unfinished.length, 1, 'one fix of kind unfinished');
  assert.match(unfinished[0].body, /no endpoint/);
  assert.equal(fix, 0);
  const a2 = await go('A-2', () => Object.assign(new Error('outbound screen refused: private-words (1 line); the owner refused'), { kind: 'refused' }));
  assert.equal(a2.retries, 0, 'his Stop is not retried');
  assert.notEqual(db.openQuestion('A-2'), null, 'A-2 asks');
  const a3 = await go('A-3', unknown, {});
  assert.equal(a3.retries, 3, 'no place to file a fix: it runs again 3 times, then holds');
  assert.equal(db.openQuestion('A-3'), null, 'no question');
  assert.equal(stuck(db, 'A-3').length, 1, 'one alarm');
  assert.match(stuck(db, 'A-3')[0].text, /broke 4 times/);
});

test('an engine fix that breaks the same way never files a fix for itself and never waits on itself: it holds with an alarm', async () => {
  const db = board();
  const engine = { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw unknown(); } } } };
  await breakOut(db, start(db, 'S-9'), engine);
  const [fix] = fixesUnder(db, 'O-1');
  assert.deepEqual(db.ticket('S-9').blockers, [fix.id]);
  const run = `${fix.id}#1`;
  assert.ok(db.startRun({ id: run, ticket: fix.id, job: 'build', runbook: bundleOf({ build }, 'build') }));
  await breakOut(db, run, engine);
  assert.deepEqual(db.ticket(fix.id).blockers ?? [], [], 'the fix waits on nothing');
  assert.equal(fixesUnder(db, 'O-1').length, 1, 'no second fix');
  assert.equal(db.openQuestion(fix.id), null, 'no question');
  assert.equal(stuck(db, fix.id).length, 1, 'one alarm');
});

test('a cause in the owner classes still posts the question, with the cause named', async () => {
  const db = board();
  const run = start(db, 'M-1');
  const agent = { run: async () => { throw Object.assign(new Error('the card was declined'), { kind: 'fatal', class: 'money' }); } };
  await executeRun(db, run, { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent } });
  const q = db.openQuestion('M-1').body;
  assert.match(q.text, /keeps failing: what next\?$/);
  assert.match(q.evidence.join('\n'), /the card was declined/);
  assert.match(q.body, /Cause: This is in the money class, which only you decide/);
  assert.match(q.evidence[0], /^Cause: .*money class/);
  assert.equal(fixesOf(db).length, 0, 'nothing filed');
});

test('a push refused because the branch does not build on main goes back to the build to merge main once, with no question', async () => {
  const db = board();
  const run = start(db, 'B-1');
  const told = [];
  const agent = { run: async ({ instructions }) => { told.push(instructions); return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { throw Object.assign(new Error('push of of/B-1 refused: it does not build on origin/main, so nothing was pushed; make the branch again from the current origin/main'), { kind: 'refused' }); } };
  const engine = { runbooks: { build }, rules, waits, adapters: { tracker: local({ db }), agent } };
  const first = await executeRun(db, run, engine);
  assert.equal(first.redo, 'make', JSON.stringify(first));
  assert.equal(db.openQuestion('B-1'), null, 'no question');
  again(db, run);
  await executeRun(db, run, engine);
  assert.ok(told.at(-1).some(i => /Cause: The branch does not build on the newest main.*merge origin\/main into this branch/s.test(i)), 'the build is told the cause and the merge');
  assert.equal(db.openQuestion('B-1'), null, 'no question');
});

test('a branch that cannot update for conflicts goes back to the build to merge main once, then files an engine fix', async () => {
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
  assert.ok(told.at(-1).some(i => /Cause: The pull request branch cannot be brought up to date.*merge origin\/main into this branch.*never a force push/s.test(i)), 'the build is told the cause and the merge');
  assert.equal(db.openQuestion('C-1'), null, 'no question');
  const [fix] = fixesUnder(db, 'O-1');
  assert.match(fix.body, /sent back once to rebase, and the branch still conflicts/);
  assert.deepEqual(db.ticket('C-1').blockers, [fix.id], 'the fix sits under its own outcome');
  assert.equal(fix.parent, 'O-1');
});

test('a branch GitHub cannot rebase goes back to the build once to be one commit on main; a second refusal files an engine fix, no question', async () => {
  const db = board();
  const run = start(db, 'R-1');
  const told = [];
  const agent = { run: async ({ instructions }) => { told.push(instructions); return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { throw Object.assign(new Error("gh exited 1: GraphQL: This branch can't be rebased (mergePullRequest)"), { kind: 'refused', noRebase: true }); } };
  const engine = { runbooks: { build }, rules, waits, adapters: { tracker: local({ db }), agent } };
  const first = await executeRun(db, run, engine);
  assert.equal(first.redo, 'make', JSON.stringify(first));
  assert.equal(db.openQuestion('R-1'), null, 'no question on the first refusal');
  again(db, run);
  await executeRun(db, run, engine);
  assert.ok(told.at(-1).some(i => /Cause: GitHub cannot rebase.*one commit on top of the newest main.*git reset --soft origin\/main/s.test(i)), 'the build is told the cause and the one-commit fix');
  assert.equal(db.openQuestion('R-1'), null, 'the second refusal asks no one');
  const [fix, ...more] = fixesUnder(db, 'O-1');
  assert.equal(more.length, 0);
  assert.match(fix.body, /sent back once to make the branch one commit on top of main, and GitHub still refuses the merge/);
  assert.equal(told.length, 2, 'sent back once only');
});

test('a merge commit the engine made after the send-back does not use it up: the build is sent back again, and the owner is not asked', async () => {
  const db = board();
  const run = start(db, 'R-2');
  const told = [];
  const agent = { run: async ({ instructions }) => { told.push(instructions); return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { throw Object.assign(new Error("gh exited 1: GraphQL: This branch can't be rebased (mergePullRequest)"), { kind: 'refused', noRebase: true }); } };
  const engine = { runbooks: { build }, rules, waits, adapters: { tracker: local({ db }), agent } };
  assert.equal((await executeRun(db, run, engine)).redo, 'make');
  again(db, run);
  // The build made one commit on main; main moved, and the engine merged main in to settle a conflict (the merge GitHub refuses).
  db.addEntry({ ticket: 'R-2', kind: 'finding', key: `${settledMergeKey(run)}1`, body: { run, step: 'build/merged', commit: 'abc123' } });
  const second = await executeRun(db, run, engine);
  assert.equal(db.openQuestion('R-2'), null, 'no question: the merge commit is the engine\'s');
  assert.equal(second.redo, 'make', JSON.stringify(second));
  again(db, run);
  await executeRun(db, run, engine);
  assert.ok(told.at(-1).some(i => /engine's own/.test(i)), 'the build is told the merge commit is the engine\'s');
  assert.equal(told.length, 3);
  assert.equal(db.openQuestion('R-2'), null, 'no question');
  assert.equal(fixesUnder(db, 'O-1').length, 1, 'a refusal with no new engine merge after the send-back files an engine fix');
});

test('with no HOME configured, no engine fix is filed on the user\'s board: it holds with an alarm, no question', async () => {
  const db = board();
  const run = start(db, 'N-0');
  like3042(db, run);
  await executeRun(db, run, { runbooks: { build }, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } });
  assert.equal(fixesUnder(db, 'O-1').length, 0);
  assert.equal(db.openQuestion('N-0'), null);
  assert.equal(stuck(db, 'N-0').length, 1);
});

test('with no outcome to file engine fixes in, an engine cause holds with an alarm that names the cause, no question', async () => {
  const db = board();
  db.upsertTicket({ id: 'N-1', source: 'local', title: 'N-1', job: 'build' });
  const run = 'N-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'N-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  like3042(db, run);
  await executeRun(db, run, { runbooks: { build }, adapters: { tracker: local({ db }), agent: { run: async () => { throw lacks(); } } } });
  assert.equal(db.openQuestion('N-1'), null);
  assert.match(stuck(db, 'N-1')[0].text, /Cause: The seen-build send-back is given once/);
});

// The run record of an outcome's look on a repository that was archived on GitHub: the step's push was refused with a 403. It ran
// again 3 times as a fault with no cause found, then filed an engine fix with the cause "unknown".
const ARCHIVED = "git exited 128: remote: This repository was archived so it is read-only.\nfatal: unable to access 'https://github.com/someone/old-tool.git/': The requested URL returned error: 403";
const look = { id: 'review', steps: [{ id: 'review', kind: 'agent', index: 'review.md' }] };

test('a look refused because its repository is archived is held with that reason: no retry, no fix ticket, no question', async () => {
  const db = board();
  db.upsertTicket({ id: 'A-1', source: 'local', title: 'An audit round', job: 'review', parent: 'O-1', outcome: 'O-1' });
  const run = 'A-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'A-1', job: 'review', runbook: bundleOf({ review: look }, 'review') }));
  let ran = 0;
  const engine = { runbooks: { review: look }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { ran++; throw Object.assign(new Error(ARCHIVED), { kind: 'fatal' }); } } } };
  const res = await executeRun(db, run, engine);
  assert.equal(res.archived, true, JSON.stringify(res));
  assert.equal(db.run(run).state, 'waiting');
  assert.equal(db.keyed(`unknown:${run}:`).length, 0, 'no retry as a fault with no cause found');
  assert.equal(db.tickets().filter(t => /^Fix the engine fault/.test(t.title ?? '')).length, 0, 'no engine fix ticket');
  assert.equal(db.entries('A-1', 'question').length, 0, 'no question to the owner');
  assert.equal(ran, 1);
  assert.match(explainer(db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }]))(db.ticket('A-1')), /its repository is archived/);
});

test('a build on an archived repository is held with that reason, with no retry and no fix ticket, and starts again by itself once it is open', async () => {
  const db = board();
  const ship = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'push', kind: 'code', run: 'push' }] };
  db.upsertTicket({ id: 'B-1', source: 'local', title: 'B-1', job: 'build', parent: 'O-1', outcome: 'O-1' });
  const run = 'B-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'B-1', job: 'build', runbook: bundleOf({ build: ship }, 'build') }));
  let archived = true, made = 0, pushes = 0;
  const engine = { runbooks: { build: ship }, rules, code: { push: () => { pushes++; if (archived) throw Object.assign(new Error(`push of of/B-1 failed: ${ARCHIVED}`), { kind: 'fatal' }); return 'of/B-1'; } },
    adapters: { tracker: local({ db }), github: { archived: async () => archived }, agent: { run: async () => { made++; return { status: 'done', result: 'built' }; } } } };
  const res = await executeRun(db, run, engine);
  assert.equal(res.archived, true, JSON.stringify(res));
  const card = () => explainer(db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }]))(db.ticket('B-1'));
  assert.match(card(), /held: its repository is archived/);
  assert.equal(db.keyed(`unknown:${run}:`).length, 0, 'no retry');
  assert.equal(db.tickets().filter(t => /^Fix the engine fault/.test(t.title ?? '')).length, 0, 'no fix ticket');
  assert.equal(db.entries('B-1', 'question').length, 0, 'no question');
  assert.equal(db.waitingStep(run).output.until.recheck, false, 'only the hourly look ends the hold');
  // Still archived at the next look: it stays held and pushes nothing.
  again(db, run);
  assert.equal((await executeRun(db, run, engine)).archived, true);
  assert.equal(pushes, 1, 'no push while it is archived');
  // Open again: the step runs again by itself and the build goes on.
  archived = false;
  again(db, run);
  const after = await executeRun(db, run, engine);
  assert.equal(after.state, 'done', JSON.stringify(after));
  assert.equal(pushes, 2);
  assert.equal(made, 1, 'the build is not made again');
});

// Live, 2026-12-25: a build ended with the same wrong-shape fault 12 times, each ten minutes apart, and was never repaired.
test('a step that fails three times in a row with the same shape fault stops its timed tries and files an engine fix', async () => {
  const db = board();
  db.upsertTicket({ id: 'O-1', source: 'local', body: 'Goal\n\nDone when:\n- First\n- Second' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', parent: 'O-1', outcome: 'O-1', line: 2 });
  const fault = () => Object.assign(new Error('S-1 ended done with tickets owed and none filed: goal O-1 has lines that no ticket serves.'), { kind: 'fatal', shape: true });
  const engine = { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run: async () => { throw fault(); } } } };
  const run = 'S-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'S-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  for (let i = 0; i < 2; i++) {
    const res = await executeRun(db, run, engine);
    assert.equal(res.state, 'waiting', `try ${i + 1} is held`);
    assert.equal(fixesUnder(db, 'O-1').length, 0, `no fix before the third failure (try ${i + 1})`);
    again(db, run);
  }
  const res = await executeRun(db, run, engine);
  assert.notEqual(res.state, 'failed');
  assert.equal(fixesUnder(db, 'O-1').length, 1, 'the third failure files one engine fix');
});

test('a merge refused because the pull request stays a draft files an engine fix with its own cause code, and asks no one', async () => {
  const db = board();
  const run = start(db, 'R-9');
  const agent = { run: async () => ({ status: 'done', result: 'ok' }) };
  const waits = { merged: () => { throw Object.assign(new Error('gh exited 1: GraphQL: Pull Request is still a draft (mergePullRequest)'), { kind: 'refused' }); } };
  const engine = { runbooks: { build }, rules, waits, adapters: { tracker: local({ db }), agent } };
  await executeRun(db, run, engine);
  assert.equal(db.openQuestion('R-9'), null);
  assert.ok(db.keyed('fault:').some(e => e.body?.code === 'pr-draft'), 'the record carries the pr-draft code');
});
