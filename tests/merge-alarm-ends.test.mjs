// The alarms an older engine raised about its own merges go away: nothing raises or clears them now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { clearOldMergeAlarms } from '../src/step-fails.mjs';

test('the old merge alarms clear, and every other alarm stays', () => {
  const db = open(':memory:');
  for (const key of ['merge-stuck:E-1', 'rearm:r1:7', 'behind:r1', 'held:r1', 'disarm:r1:arm', 'disarmfail:r1', 'disarmwait:r1', 'stuck:E-1', 'held-other']) db.alarm({ key, text: 'x' });
  clearOldMergeAlarms(db);
  assert.deepEqual(db.alarms().map(a => a.key).sort(), ['held-other', 'stuck:E-1']);
});

test('an old merge alarm goes with its history, so its clear is no recovery for the repeat rule', () => {
  const db = open(':memory:');
  db.alarm({ key: 'merge-stuck:E-1', ticket: 'E-1', text: 'pull request 5 has not merged', cause: 'held' });
  clearOldMergeAlarms(db);
  assert.equal(db.alarmRows().filter(r => r.key === 'merge-stuck:E-1').length, 0);
});

test('a retired merge alarm that is still in the store files no fix ticket and is dropped by the alarm pass', async () => {
  const { survey, actOnAlarms } = await import('../src/alarm-fix.mjs');
  const db = open(':memory:');
  for (let i = 0; i < 3; i++) db.alarm({ key: 'merge-stuck:E-2', ticket: 'E-2', text: 'pull request 70 has not merged', cause: 'held' });
  assert.equal(survey(db).groups.length, 0);
  await actOnAlarms(db, {}, {});
  assert.equal(db.alarmRows().length, 0);
});

test('a retired merge alarm is never stored, whichever writer raises it', () => {
  const db = open(':memory:');
  for (let i = 0; i < 3; i++) db.alarm({ key: 'merge-stuck:E-3', ticket: 'E-3', text: 'pull request 48 has not merged in 60 minutes', cause: 'held' });
  assert.equal(db.alarmRows().length, 0);
});
