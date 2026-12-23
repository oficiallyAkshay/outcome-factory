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
  db.upsertTicket({ id: 'ABC-1', source: 'local', title: 'Show the count', body: 'Make the board page show the count.', job: 'build', intent: 'open', repo: 'app' });
  const run = 'ABC-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'ABC-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  const given = [];
  const hub = { changed: async () => true, changedFiles: async () => ['site/index.html'], push: async () => 'pushed', openPr: async () => 'https://github.com/o/r/pull/7' };
  const adapters = { tracker: local({ db }), githubFor: () => hub, agent: { run: async ({ instructions }) => { given.push(instructions); return { status: 'done', result: 'Built.' }; }, dir: async () => dir } };
  const engine = { runbooks: { build }, rules: {}, adapters, code: builtins(adapters).code };
  return { db, run, given, go: () => executeRun(db, run, engine) };
}
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));

test('the question about a build that ended without screenshots after its send-back names that fault', async () => {
  const { db, go, given } = board();
  const res = await go();
  assert.equal(res.state, 'waiting');
  assert.equal(given.length, 2, 'sent back once');
  const q = db.openQuestion('ABC-1').body;
  assert.doesNotMatch(q.body, /found no cause/);
  assert.match(q.body, /Cause: The agent was sent back once to fix this, and its answer still had the fault: the build changes something the owner sees and ended without images/);
});

test('after a Try again with no note, a build with no screenshots is sent back once with what its last try lacked before it stops', async () => {
  const { db, run, go, given } = board();
  await go();
  const { round } = db.openQuestion('ABC-1');
  assert.ok(answer(db, 'ABC-1', { round, choice: 'Try again' }));
  again(db, run);
  await go();
  assert.equal(given.length, 4, 'the retried build is sent back once more before it stops');
  const told = given[2].join('\n');
  assert.match(told, /Your last try of this step ended with this fault: blocked: the build changes something the owner sees and ended without images/);
  assert.match(told, /"images":\[\{"label"/, 'it says what the RESULT must hold');
  assert.match(given[3].join('\n'), /no screenshots of the built app/, 'the fresh send-back');
  const keys = db.entries('ABC-1', 'instruction').map(x => x.key).filter(k => k.startsWith('seen-build:'));
  assert.deepEqual(keys, [`seen-build:${run}:build/make`, `seen-build:${run}:build/make~try1`]);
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
  const asked = await askFailure(db, { ticket: 'ABC-2', run, sid: 'build/check', error: 'the check broke', kind: 'fatal' });
  assert.ok(answer(db, 'ABC-2', { round: asked.asked, choice: 'Try again' }));
  let calls = 0;
  const adapters = { tracker: local({ db }), agent: { run: async () => { calls++; return { status: 'done', result: 'The gate failed.', gate: 'fail' }; } } };
  const go = () => runJob(db, { run, runbook: book, ticket: db.ticket('ABC-2'), adapters, waits: { ok: async () => true } });
  assert.equal((await go()).redo, 'make');
  await go();
  assert.equal(calls, 2, 'the build is sent back once more before it stops');
  assert.ok(db.entries('ABC-2', 'instruction').some(x => x.key === `gate-fail:${run}:build/make~try1`));
});
