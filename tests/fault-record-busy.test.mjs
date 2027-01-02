// A fault record whose write meets a lock is written again, so the lock raises no fault-record alarm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordFault, writeWaiting } from '../src/fault-record.mjs';

test('a write that is locked twice then clears is written and raises no alarm', () => {
  let n = 0; const alarms = [];
  const db = { keyed: () => [], alarm: a => alarms.push(a), addEntry: () => { if (++n < 3) throw new Error('database is locked'); return true; } };
  assert.equal(recordFault(db, { code: 'idle', key: 'fault:idle:1' }), 'fault:idle:1');
  assert.equal(n, 3);
  assert.deepEqual(alarms, []);
});

test('a lock that never clears still raises the one alarm, and another error is not retried', () => {
  const alarms = []; let n = 0;
  const db = { keyed: () => [], alarm: a => alarms.push(a), addEntry: () => { n++; throw new Error('database is locked'); } };
  assert.equal(recordFault(db, { code: 'idle', key: 'fault:idle:2' }), null);
  assert.equal(alarms.length, 1);
  let m = 0;
  assert.throws(() => writeWaiting(() => { m++; throw new Error('other'); }), /other/);
  assert.equal(m, 1);
});
