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
