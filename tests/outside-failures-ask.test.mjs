// A job that keeps dying at start, or a run with no runbook, follows the rule of a failed step of no owner class: no question, the step is
// held with one alarm for the ticket and step, and the run is never ended as failed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { executeRun } from '../src/runner.mjs';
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

const stuck = db => db.alarms().filter(a => a.key.startsWith('engine:stuck:'));

test('a job that keeps dying at start asks nothing: its step is held with one alarm, and the run is not failed', async () => {
  const { db, spin } = dying(['T-1']);
  await spin(() => db.runsIn('waiting').length);
  assert.equal(db.runsIn('failed').length, 0);
  assert.equal(db.runsIn('waiting').length, 1);
  assert.equal(db.openQuestion('T-1'), null, 'no question');
  assert.notEqual(db.ticket('T-1').stage, 'stopped');
  const [a, ...more] = stuck(db);
  assert.equal(more.length, 0, 'one alarm');
  assert.match(a.key, /^engine:stuck:T-1:/);
  assert.match(a.text, /job .* died \d+ times before any step wrote/);
  assert.ok(db.keyed('stepfail:T-1:').length >= 1, 'the failed step is stored');
});

test('the same start fault on two tickets holds both, with no question', async () => {
  const { db, spin } = dying(['T-1', 'T-2']);
  await spin(() => db.runsIn('waiting').length === 2);
  assert.equal(db.runsIn('waiting').length, 2);
  assert.equal(db.openQuestionIds().length, 0, 'no question');
  assert.equal(stuck(db).length, 2, 'one alarm for each ticket and step');
  assert.equal(db.runsIn('failed').length, 0);
});

test('a start fault never reaches the question table: a table that refuses the write changes nothing, the step is held with its alarm', async () => {
  const { db, spin } = dying(['T-1']);
  db.openQuestion = () => { throw new Error('the questions table refused the write'); };
  await spin(() => db.runsIn('waiting').length);
  assert.equal(db.runsIn('waiting').length, 1);
  assert.equal(db.runsIn('failed').length, 0);
  const run = db.runsIn('waiting')[0].id;
  assert.match(stuck(db)[0]?.text ?? '', /keeps failing and is not asked about/);
  assert.ok(db.waitingStep(run)?.output?.failure, 'the step holds the failure for the next pass');
});

const T = id => ({ id, source: 'test', job: 'gone', outcome: 'a' });
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));

test('a run with no runbook asks nothing: it is held with one alarm that stays across runs, and the wait grows', async () => {
  const db = open(':memory:');
  db.upsertTicket(T('N-1'));
  assert.ok(db.startRun({ id: 'r-1', ticket: 'N-1', job: 'gone' }));
  const res = await executeRun(db, 'r-1', { runbooks: {} });
  assert.equal(res.state, 'waiting', JSON.stringify(res));
  assert.equal(db.run('r-1').state, 'waiting');
  assert.notEqual(db.ticket('N-1').stage, 'stopped');
  assert.equal(db.openQuestion('N-1'), null, 'no question');
  assert.match(db.alarms().find(a => a.key === 'engine:stuck:N-1:gone/runbook')?.text ?? '', /hold 1\).*no runbook gone/);
  assert.equal(db.keyed('stepfail:N-1:').length, 1, 'the failure is stored first');
  again(db, 'r-1');
  assert.equal((await executeRun(db, 'r-1', { runbooks: {} })).state, 'waiting');
  assert.equal(db.openQuestion('N-1'), null);
  assert.match(db.alarms().find(a => a.key === 'engine:stuck:N-1:gone/runbook')?.text ?? '', /hold 2\)/, 'the hold count goes on');
  assert.equal(db.alarms().filter(a => a.key.startsWith('engine:stuck:')).length, 1, 'one alarm');
});

test('a run with no runbook is held even when the question table refuses writes', async () => {
  const db = open(':memory:');
  db.upsertTicket(T('N-2'));
  assert.ok(db.startRun({ id: 'r-2', ticket: 'N-2', job: 'gone' }));
  db.openQuestion = () => { throw new Error('the questions table refused the write'); };
  const res = await executeRun(db, 'r-2', { runbooks: {} });
  assert.equal(res.state, 'waiting', JSON.stringify(res));
  assert.equal(db.run('r-2').state, 'waiting');
  assert.match(db.alarms().find(a => a.key === 'engine:stuck:N-2:gone/runbook')?.text ?? '', /keeps failing/);
});
