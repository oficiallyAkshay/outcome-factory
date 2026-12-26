// A "Try again" of the owner tells the retried build what its last try lacked, and gives its once-only send-backs again: before, the
// send-back was already used in the run, so the retried build stopped at once with no word of what was missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { executeRun, runJob, bundleOf } from '../src/runner.mjs';
import { askFailure } from '../src/failure.mjs';
import { builtins } from '../src/steps.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'github.push' }, { id: 'open', kind: 'code', run: 'github.pr.open' }] };

// A build of a page that ends "done" with no screenshots each time.
function board() {
  const db = open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'of-retry-'));
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review', body: 'Goal\n\nDone when:\n- First' });
  db.upsertTicket({ id: 'ABC-1', source: 'local', title: 'Show the count', body: 'Make the board page show the count.', job: 'build', parent: 'O-1', outcome: 'O-1', line: 1, intent: 'open', repo: 'app' });
  const run = 'ABC-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'ABC-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  const given = [];
  const hub = { changed: async () => true, changedFiles: async () => ['site/index.html'], push: async () => 'pushed', openPr: async () => 'https://github.com/o/r/pull/7' };
  const adapters = { tracker: local({ db }), githubFor: () => hub, agent: { run: async ({ instructions }) => { given.push(instructions); return { status: 'done', result: 'Built.' }; }, dir: async () => dir } };
  const engine = { runbooks: { build }, rules: { filing: { alarms: { under: 'FIXES', repo: 'engine' } } }, adapters, code: builtins(adapters).code };
  return { db, run, given, go: () => executeRun(db, run, engine) };
}
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));

test('a build that ends without screenshots after every send-back ends as an engine fault and asks no question', async () => {
  const { db, go, given } = board();
  const res = await go();
  assert.equal(res.state, 'cancelled');
  assert.equal(given.length, 4, 'sent back three times, the last a fresh try');
  assert.equal(db.openQuestion('ABC-1'), null);
  assert.ok(db.tickets().some(t => t.id !== 'FIXES' && t.id !== 'O-1' && t.id !== 'ABC-1'), 'an engine fix ticket is filed');
  assert.ok(db.ticket('ABC-1').blockers.length, 'the ticket waits on it');
});

test('a Try again that sends the work back to an earlier agent step gives that step its once-only send-backs again', async () => {
  const db = open(':memory:');
  const book = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'check', kind: 'wait', until: 'ok', onConflict: 'make' }] };
  db.upsertTicket({ id: 'ABC-2', source: 'local', title: 'Fix the count', job: 'build', intent: 'open' });
  const run = 'ABC-2#1';
  assert.ok(db.startRun({ id: run, ticket: 'ABC-2', job: 'build', runbook: bundleOf({ build: book }, 'build') }));
  // The first try used the build's gate-fail send-back, then the check broke and the owner was asked.
  db.addEntry({ ticket: 'ABC-2', kind: 'instruction', key: `gate-fail:${run}:build/make`, body: { text: 'Your result says the gate failed and gives no findings list.' } });
  db.setStep(run, 'build/make', 'done', { status: 'done', result: 'Built.' });
  const asked = await askFailure(db, { ticket: 'ABC-2', run, sid: 'build/check', error: 'the check broke', kind: 'fatal', class: 'owner' });
  assert.ok(answer(db, 'ABC-2', { round: asked.asked, choice: 'Try again' }));
  let calls = 0;
  const adapters = { tracker: local({ db }), agent: { run: async () => { calls++; return { status: 'done', result: 'The gate failed.', gate: 'fail' }; } } };
  const go = () => runJob(db, { run, runbook: book, ticket: db.ticket('ABC-2'), adapters, waits: { ok: async () => true } });
  assert.equal((await go()).redo, 'make');
  await go();
  assert.equal(calls, 2, 'the build is sent back once more before it stops');
  assert.ok(db.entries('ABC-2', 'instruction').some(x => x.key === `gate-fail:${run}:build/make~try1:redo1`));
});

test('a redo that the engine diagnosed (a conflict with main) gives the gate-fail send-back again, so the run does not stop', async () => {
  const db = open(':memory:');
  const book = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  db.upsertTicket({ id: 'ABC-3', source: 'local', title: 'Fix the count', job: 'build', intent: 'open' });
  const run = 'ABC-3#1';
  assert.ok(db.startRun({ id: run, ticket: 'ABC-3', job: 'build', runbook: bundleOf({ build: book }, 'build') }));
  // An earlier round used the send-back; then a conflict redo was kept under a diagnosed key.
  db.addEntry({ ticket: 'ABC-3', kind: 'instruction', key: `gate-fail:${run}:build/make`, body: { text: 'Your result says the gate failed and gives no findings list.' } });
  db.addEntry({ ticket: 'ABC-3', kind: 'instruction', key: `diagnosed:${run}:build/push:update-conflict`, body: { text: 'The pull request conflicts with main.', conflict: true } });
  let calls = 0;
  const adapters = { tracker: local({ db }), agent: { run: async () => { calls++; return { status: 'done', result: 'The gate failed.', gate: 'fail' }; } } };
  await runJob(db, { run, runbook: book, ticket: db.ticket('ABC-3'), adapters, waits: {} });
  assert.equal(calls, 2, 'the redo is sent back once more before it stops');
  assert.ok(db.entries('ABC-3', 'instruction').some(x => x.key === `gate-fail:${run}:build/make:redo1`));
});

test('a conflict redo after a used gate-fail send-back ends without the once-only fault', async () => {
  const db = open(':memory:');
  const book = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  db.upsertTicket({ id: 'ABC-4', source: 'local', title: 'Fix the count', job: 'build', intent: 'open' });
  const run = 'ABC-4#1';
  assert.ok(db.startRun({ id: run, ticket: 'ABC-4', job: 'build', runbook: bundleOf({ build: book }, 'build') }));
  db.addEntry({ ticket: 'ABC-4', kind: 'instruction', key: `gate-fail:${run}:build/make`, body: { text: 'Your result says the gate failed and gives no findings list.' } });
  db.addEntry({ ticket: 'ABC-4', kind: 'instruction', key: `redo:${run}:build/check:1`, body: { text: 'The pull request conflicts with main: other pull requests merged while this one ran.', conflict: true } });
  let calls = 0;
  const adapters = { tracker: local({ db }), agent: { run: async () => { calls += 1; return calls === 1 ? { status: 'done', result: 'The gate failed.', gate: 'fail' } : { status: 'done', result: 'Resolved.', gate: 'pass', leftOut: [] }; } } };
  await runJob(db, { run, runbook: book, ticket: db.ticket('ABC-4'), adapters, waits: {} });
  assert.equal(calls, 2, 'the redo is sent back once more, not stopped');
  assert.ok(db.entries('ABC-4', 'instruction').some(x => x.key === `gate-fail:${run}:build/make:redo1`));
});

test('a conflict redo kept under a plain redo key gives the gate-fail send-back again, and the run ends with no question', async () => {
  const db = open(':memory:');
  const book = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'agent', index: 'p.md' }] };
  db.upsertTicket({ id: 'ABC-4', source: 'local', title: 'Fix the count', job: 'build', intent: 'open' });
  const run = 'ABC-4#1';
  assert.ok(db.startRun({ id: run, ticket: 'ABC-4', job: 'build', runbook: bundleOf({ build: book }, 'build') }));
  db.addEntry({ ticket: 'ABC-4', kind: 'instruction', key: `gate-fail:${run}:build/make`, body: { text: 'Your result says the gate failed and gives no findings list.' } });
  db.addEntry({ ticket: 'ABC-4', kind: 'instruction', key: `redo:${run}:build/push:1`, body: { text: 'The pull request conflicts with main: other pull requests merged while this one ran.', conflict: true } });
  let calls = 0;
  const adapters = { tracker: local({ db }), agent: { run: async () => { calls++; return { status: 'done', result: 'The gate failed.', gate: 'fail' }; } } };
  await runJob(db, { run, runbook: book, ticket: db.ticket('ABC-4'), adapters, waits: {} });
  assert.equal(calls, 4, 'the redo is sent back once more, then the step ends and the push step runs the same way');
  assert.ok(db.entries('ABC-4', 'instruction').some(x => x.key === `gate-fail:${run}:build/make:redo1`));
  assert.ok(!db.entries('ABC-4', 'question').length, 'no question for the owner');
});

test('a conflict redo of a run that already used its gate-fail send-back, twice over, gives the send-back again each time', async () => {
  const db = open(':memory:');
  const book = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  db.upsertTicket({ id: 'ABC-4', source: 'local', title: 'Fix the count', job: 'build', intent: 'open' });
  const run = 'ABC-4#1798194590648-99';
  assert.ok(db.startRun({ id: run, ticket: 'ABC-4', job: 'build', runbook: bundleOf({ build: book }, 'build') }));
  const conflict = 'The pull request conflicts with main: other pull requests merged while this one ran. Fetch origin, merge origin/main into the branch and resolve each conflict.';
  db.addEntry({ ticket: 'ABC-4', kind: 'instruction', key: `gate-fail:${run}:build/make`, body: { text: 'Give findings.' } });
  db.addEntry({ ticket: 'ABC-4', kind: 'instruction', key: `redo:${run}:build/pr:1`, body: { text: conflict, conflict: true } });
  db.addEntry({ ticket: 'ABC-4', kind: 'instruction', key: `gate-fail:${run}:build/make:redo1`, body: { text: 'Give findings.' } });
  db.addEntry({ ticket: 'ABC-4', kind: 'instruction', key: `redo:${run}:build/pr:retry:conflict1`, body: { text: conflict, conflict: true } });
  let calls = 0;
  const adapters = { tracker: local({ db }), agent: { run: async () => { calls++; return { status: 'done', result: 'The gate failed.', gate: 'fail' }; } } };
  await runJob(db, { run, runbook: book, ticket: db.ticket('ABC-4'), adapters, waits: {} });
  assert.equal(calls, 2, 'the second redo is sent back once more before it stops');
  assert.ok(db.entries('ABC-4', 'instruction').some(x => x.key === `gate-fail:${run}:build/make:redo2`));
});
