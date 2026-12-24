import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faultSoon, healed, FAIL_STREAK } from '../src/engine-alarm.mjs';

const fakeDb = () => { const a = new Set(); return { a, alarm: ({ key }) => a.add(key), clearAlarm: key => a.delete(key), kv: () => null, now: () => 1 }; };

test('a failure alarms only at the third in a row, and a success starts the count again', () => {
  const db = fakeDb();
  for (let i = 1; i < FAIL_STREAK; i++) faultSoon(db, 'streak-test', new Error('x'));
  assert.equal(db.a.size, 0);
  healed(db, 'streak-test');
  for (let i = 1; i < FAIL_STREAK; i++) faultSoon(db, 'streak-test', new Error('x'));
  assert.equal(db.a.size, 0);
  faultSoon(db, 'streak-test', new Error('x'));
  assert.deepEqual([...db.a], ['engine:streak-test']);
});
