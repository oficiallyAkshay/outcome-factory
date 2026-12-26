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
