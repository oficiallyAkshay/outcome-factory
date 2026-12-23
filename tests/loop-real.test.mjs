// A loop is a step whose agent was started anew the limit's number of times with no progress between the starts. A build that lives
// through engine restarts and a run that waits for an answer are never one; the report names the kind of step and why it started again.
// A fixed finding with no cause place that a look still sees is never reverted: one ticket asks for the cause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { THRESHOLDS, createFaults } from '../src/faults.mjs';
import { recordFindings, setFinding } from '../src/watch.mjs';

const ID = '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41';
const N = THRESHOLDS.loop.repeats;
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];

function launch(t) {
  const home = mkdtempSync(join(tmpdir(), 'of-loop-'));
  const consentFile = join(home, 'consent.json');
  writeFileSync(consentFile, JSON.stringify({ usage: true, install_id: ID }));
  const bodies = [];
  const fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
  const faults = createFaults({ home, now: () => t, sendOpts: { consentFile, key: 'phc_test', fetch, isTest: true }, appVersion: '1.4.0' });
  return { faults, events: () => bodies.map(b => b.batch[0]) };
}
const newRun = t => {
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Goal', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  return db;
};
const start = (db, why) => { db.setStep('T-1#1', 'build/code', 'running'); db.startedStep('T-1#1', 'build/code', why); };
const watch = (faults, db) => faults.watch(db, { lanes: LANES, slots: 0, paused: true });

test('a build that lives through three engine restarts reports no loop', async () => {
  const t = 1_800_000_000_000;
  const db = newRun(t), { faults, events } = launch(t);
  start(db, 'first');
  for (let i = 0; i < N; i++) start(db, 'restart');
  assert.ok(db.step('T-1#1', 'build/code').attempts > N, 'the attempts count every start, as before');
  await watch(faults, db);
  assert.equal(events().length, 0);
});

test('a run that waits for an answer with the limit\'s attempts reports no loop', async () => {
  const t = 1_800_000_000_000;
  const db = newRun(t), { faults, events } = launch(t);
  start(db, 'first');
  for (let i = 0; i < N; i++) start(db, 'send-back');
  db.setStep('T-1#1', 'build/code', 'waiting', { until: { kind: 'question', ticket: 'T-1', round: 1 } });
  assert.equal(db.step('T-1#1', 'build/code').state, 'waiting');
  await watch(faults, db);
  assert.equal(events().length, 0, 'an open question is no loop');
});

test('a step started anew the limit\'s number of times with no progress reports one loop with the reason of its restarts', async () => {
  const t = 1_800_000_000_000;
  const db = newRun(t), { faults, events } = launch(t);
  start(db, 'first');
  for (let i = 0; i < N - 1; i++) start(db, 'send-back');
  await watch(faults, db);
  assert.equal(events().length, 0, 'one start short of the limit');
  start(db, 'send-back');
  await watch(faults, db);
  await watch(faults, db);
  const got = events().map(e => e.properties);
  assert.equal(got.length, 1, 'one report in a launch');
  assert.equal(got[0].kind, 'loop');
  assert.equal(got[0].step_why, 'send-back');
  start(db, 'answer');
  assert.equal(db.step('T-1#1', 'build/code').fresh, 0, 'an answer is progress');
});

test('a fixed finding with no cause place that a look still sees opens no revert', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'Goal\n\n## Done when\n- fine' });
  const seen = (fingerprint, extra = {}) => ({ fingerprint, measure: 1, title: 't', detail: 'd', state: '2.0.0', holdsFix: true, ...extra });
  recordFindings(db, 'G', [seen('engine_fault:loop'), seen('engine_fault:loop:src/a.mjs#run', { cause: { file: 'src/a.mjs', function: 'run' } })]);
  for (const fp of ['engine_fault:loop', 'engine_fault:loop:src/a.mjs#run']) setFinding(db, 'G', fp, { state: 'fixed', fix: `F-${fp.length}`, fixedIn: '1.5.0' });
  const reverts = [], stillSeen = [];
  recordFindings(db, 'G', [seen('engine_fault:loop'), seen('engine_fault:loop:src/a.mjs#run', { cause: { file: 'src/a.mjs', function: 'run' } })], { reverts, stillSeen });
  assert.deepEqual(stillSeen.map(x => x.fingerprint), ['engine_fault:loop']);
  assert.deepEqual(reverts.map(x => x.fingerprint), ['engine_fault:loop:src/a.mjs#run'], 'a finding with a cause place is still reverted');
});
