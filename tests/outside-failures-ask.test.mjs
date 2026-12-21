// A job that keeps dying at start, or a run with no runbook, asks "Try again" or "Drop it" like a failed step; only "Drop it" ends
// the run as failed (owner, 2026-12-10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { executeRun } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';

const START_FAILS = DEFAULT_POLICY.startFails;
const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', code: 'noop' }] } };

// A controller whose jobs die before any step writes: the job process path is a folder.
function dying(tickets) {
  const dir = mkdtempSync(join(tmpdir(), 'of-outside-'));
  const db = open(join(dir, 'engine.db'));
  for (const id of tickets) db.upsertTicket({ id, source: 'test', title: id, job: 'build', intent: 'open' });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: tickets.length }], slots: tickets.length, runbooks, code: { noop: () => 1 }, process: { db: dir, engine: join(dir, 'none.mjs') }, log: () => {} });
  const spin = async (until, max = START_FAILS + 3) => {
    for (let i = 0; i < max && !until(); i++) {
      await ctl.tick();
      await ctl.settle?.();
      db.raw.prepare(`UPDATE runs SET claim_until=0 WHERE state='running'`).run();
    }
  };
  return { db, spin };
}

test('a job that keeps dying at start asks Try again or Drop it, and only Drop it ends its run as failed', async () => {
  const { db, spin } = dying(['T-1']);
  await spin(() => db.openQuestion('T-1'));
  assert.equal(db.runsIn('failed').length, 0, 'no failed run before he answers');
  assert.equal(db.runsIn('waiting').length, 1);
  assert.notEqual(db.ticket('T-1').stage, 'stopped', 'no Canceled before he answers');
  const q = db.openQuestion('T-1');
  assert.match(q.body.text, /keeps failing: what next\?$/);
  assert.match(q.body.evidence.join('\n'), /job .* died \d+ times before any step wrote/);
  assert.deepEqual(q.body.choices.map(c => c.label), ['Try again', 'Drop it']);
  assert.ok(answer(db, 'T-1', { round: q.round, choice: 'Drop it' }));
  await spin(() => db.runsIn('failed').length, START_FAILS + 3);
  assert.equal(db.runsIn('failed').length, 1, 'Drop it ends the run');
  assert.equal(db.ticket('T-1').stage, 'stopped');
  assert.ok(db.entries('T-1', 'finding').some(e => e.body.dropped && /died \d+ times before any step/.test(e.body.error)));
});

test('the same start fault on two tickets makes one question', async () => {
  const { db, spin } = dying(['T-1', 'T-2']);
  await spin(() => db.runsIn('waiting').length === 2);
  assert.equal(db.runsIn('waiting').length, 2);
  assert.equal(db.openQuestionIds().length, 1, 'one question for one fault');
  assert.equal(db.runsIn('failed').length, 0);
});

test('a start fault whose question cannot be stored waits with an alarm, never ending as failed', async () => {
  const { db, spin } = dying(['T-1']);
  const real = db.openQuestion.bind(db);
  let broken = true;
  db.openQuestion = (...a) => { if (broken && new Error().stack.includes('askFailure')) throw new Error('the questions table refused the write'); return real(...a); };
  await spin(() => db.runsIn('waiting').length);
  assert.equal(db.runsIn('waiting').length, 1);
  assert.equal(db.runsIn('failed').length, 0);
  const run = db.runsIn('waiting')[0].id;
  assert.match(db.alarms().find(a => a.key === `engine:ask:${run}`)?.text ?? '', /could not be asked.*refused the write/);
  assert.ok(db.waitingStep(run)?.output?.failure, 'the step holds the failure for the next pass');
  broken = false;
});

const T = id => ({ id, source: 'test', job: 'gone', outcome: 'a' });
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));

test('a run with no runbook asks; Try again asks again while it is missing; Drop it ends it as failed', async () => {
  const db = open(':memory:');
  db.upsertTicket(T('N-1'));
  assert.ok(db.startRun({ id: 'r-1', ticket: 'N-1', job: 'gone' }));
  const res = await executeRun(db, 'r-1', { runbooks: {} });
  assert.equal(res.state, 'waiting', JSON.stringify(res));
  assert.equal(db.run('r-1').state, 'waiting');
  assert.notEqual(db.ticket('N-1').stage, 'stopped');
  const q = db.openQuestion('N-1');
  assert.match(q.body.text, /keeps failing: what next\?$/);
  assert.match(q.body.evidence.join('\n'), /no runbook gone/);
  assert.ok(answer(db, 'N-1', { round: q.round, choice: 'Try again' }));
  again(db, 'r-1');
  assert.equal((await executeRun(db, 'r-1', { runbooks: {} })).state, 'waiting');
  const q2 = db.openQuestion('N-1');
  assert.ok(q2 && q2.round !== q.round, 'asked again');
  assert.ok(answer(db, 'N-1', { round: q2.round, choice: 'Drop it' }));
  again(db, 'r-1');
  const dropped = await executeRun(db, 'r-1', { runbooks: {} });
  assert.equal(dropped.state, 'failed');
  assert.equal(db.run('r-1').state, 'failed');
  assert.equal(db.ticket('N-1').stage, 'stopped');
});

test('a run with no runbook whose question cannot be stored waits with an alarm', async () => {
  const db = open(':memory:');
  db.upsertTicket(T('N-2'));
  assert.ok(db.startRun({ id: 'r-2', ticket: 'N-2', job: 'gone' }));
  const real = db.openQuestion.bind(db);
  db.openQuestion = () => { throw new Error('the questions table refused the write'); };
  const res = await executeRun(db, 'r-2', { runbooks: {} });
  db.openQuestion = real;
  assert.equal(res.state, 'waiting', JSON.stringify(res));
  assert.equal(db.run('r-2').state, 'waiting');
  assert.match(db.alarms().find(a => a.key === 'engine:ask:r-2')?.text ?? '', /could not be asked/);
});
