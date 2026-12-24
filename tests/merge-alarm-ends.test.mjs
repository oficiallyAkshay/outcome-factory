// A merge-stuck alarm clears by itself when its ticket ends, whatever way it ended (the alarm repeated 62 times on a Done ticket).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { clearEndedMergeAlarms } from '../src/step-fails.mjs';

const raise = (db, id) => db.alarm({ key: `merge-stuck:${id}`, ticket: id, text: 'pull request 33 has not merged in 60 minutes: the host says blocked', cause: 'held' });

test('the merge-stuck alarm of an ended ticket clears, and one of a live ticket stays', () => {
  const db = open(':memory:');
  for (const id of ['E-1', 'E-2', 'E-3']) db.upsertTicket({ id, source: 'test', job: 'j', outcome: 'a' });
  db.setIntent('E-2', 'cancelled', null, { cause: 'test', text: 'x' });
  db.setIntent('E-3', 'closed', null, { cause: 'test', text: 'x' });
  for (const id of ['E-1', 'E-2', 'E-3', 'E-gone']) raise(db, id);
  clearEndedMergeAlarms(db);
  const left = db.alarms().filter(a => a.key.startsWith('merge-stuck:')).map(a => a.key);
  assert.deepEqual(left, ['merge-stuck:E-1']);
  raise(db, 'E-2');
  clearEndedMergeAlarms(db);
  assert.equal(db.alarmed('merge-stuck:E-2').count, 0, 'it does not stand again');
});
