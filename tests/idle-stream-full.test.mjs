// A ready ticket beyond its stream's slot count is no wait beside a free slot, and an idle-wait row always names a cause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { recordIdleWaits, idleWaitCauses, idleWaitLines } from '../src/idle-wait.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 1 }];
const mk = (db, id) => db.upsertTicket({ id, source: 'test', job: 'build', repo: 'r', outcome: id, intent: 'open' });

test('a ready ticket whose stream has every slot in use is marked stream-full; with a slot left it is not', () => {
  const db = open(':memory:');
  mk(db, 'T-2');
  const free = () => explainer(db, layoutOf(lanes, 1, [])).explain(db.ticket('T-2'));
  assert.equal(free().streamFull, undefined);
  mk(db, 'T-1');
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'main', ttl: 60_000, runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } }));
  const got = free();
  assert.equal(got.code, 'line');
  assert.equal(got.streamFull, true);
});

test('a counted row without a cause reads as logged before the cause record, never unknown', () => {
  const row = { ticket: 'T-1', places: ['local'], rule: 'r', waitMs: 130000, slots: {} };
  assert.deepEqual(idleWaitCauses([row]), [['logged-before-cause-record', 1]]);
  assert.match(idleWaitLines([row])[0], /cause logged-before-cause-record/);
});

import { idleWaitLog } from '../src/idle-wait.mjs';
import { markSlotWait } from '../src/router.mjs';

const MIN = 60_000;
const pass = (db, c, ready, free = { remote: 1 }) => { recordIdleWaits(db, { free, ready, now: c.t }); c.t += 3 * MIN; recordIdleWaits(db, { free, ready, now: c.t }); };

test('a ticket ranked beyond its full stream is not recorded or counted while a Railway slot is free', () => {
  const c = { t: 1_000_000 }, db = open(':memory:', { now: () => c.t });
  mk(db, 'T-9');
  pass(db, c, [{ ticket: 'T-9', places: ['remote'], rule: '9th in x, 1 slot', streamFull: true }]);
  assert.deepEqual(idleWaitLog(db, { now: c.t }), []);
});

test('a ticket inside its stream limit and not picked beside a free slot is recorded with a named cause', () => {
  const c = { t: 1_000_000 }, db = open(':memory:', { now: () => c.t });
  mk(db, 'T-1');
  pass(db, c, [{ ticket: 'T-1', places: ['remote'], rule: '1st in x, 1 slot', cause: 'not-picked', line: 'src/controller.mjs plan pass' }]);
  const log = idleWaitLog(db, { now: c.t });
  assert.equal(log.length, 1);
  assert.equal(log[0].cause, 'not-picked');
  assert.notEqual(idleWaitCauses(log)[0][0], 'unknown');
});

test('a run waiting for a slot beside a free place is recorded with a cause that names its fix', () => {
  const c = { t: 1_000_000 }, db = open(':memory:', { now: () => c.t });
  mk(db, 'T-2');
  const run = 'T-2#1';
  assert.ok(db.startRun({ id: run, ticket: 'T-2', job: 'build', lane: 'main', ttl: 60_000, runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } }));
  db.setStep(run, 'build/make', 'waiting', { until: { kind: 'time', at: c.t } });
  assert.ok(db.moveRun(run, ['running'], 'waiting'));
  markSlotWait(db, run);
  pass(db, c, []);
  const log = idleWaitLog(db, { now: c.t });
  assert.equal(log.length, 1);
  assert.equal(log[0].cause, 'run-waits-for-slot');
  assert.match(log[0].line, /idleWaits/);
});

test('a ready ticket whose free place comes and goes for hours is counted once', () => {
  const c = { t: 1_000_000 }, db = open(':memory:', { now: () => c.t });
  mk(db, 'T-5');
  const row = [{ ticket: 'T-5', places: ['remote'], rule: '1st in x, 1 slot', cause: 'not-picked', line: 'src/controller.mjs plan pass' }];
  pass(db, c, row);
  c.t += 2 * 3600_000; // the place was full for hours; no row
  recordIdleWaits(db, { free: { remote: 0 }, ready: row, now: c.t });
  pass(db, c, row);
  assert.equal(idleWaitLog(db, { now: c.t }).length, 1);
});
