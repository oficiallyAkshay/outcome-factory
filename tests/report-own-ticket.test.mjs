// The report step comments on the ticket in the tracker. A ticket the tracker does not hold never reaches a board with that tracker
// connected (tests/tracker-only.test.mjs), so the step has no second path for one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';

test('the report of a Linear ticket still goes to Linear', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'linear', title: 't', job: 'build', intent: 'open' });
  const seen = [];
  const adapters = { tracker: { name: 'linear', comment: async (id, text, key) => { seen.push([id, key]); } } };
  await builtins(adapters).code['tracker.comment']({ db, run: 'r1', ticket: db.ticket('OSS-1'), outputs: { make: { result: 'done' } }, step: { id: 'report' } });
  assert.deepEqual(seen, [['OSS-1', 'report:r1:report']]);
  assert.equal(db.entries('OSS-1', 'finding').length, 0);
});
