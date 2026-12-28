// A run that failed on another place for a reason of that run (its pictures or files sit in that run's folder only) is no sign that no
// other place can host the ticket: it goes back to a free other place, never to this machine while that place is free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { failPlace, failedOn, mayHere, placesLeft, runLocalFault } from '../adapters/agent/cells.mjs';

const far = { slots: 1, has: { here: [], other: [], cells: [] } };
const rig = () => { const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', title: 't' }); db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }); return db; };

test('the words of a run-local fault are told from a place that cannot host the step', () => {
  assert.equal(runLocalFault('the pictures never reach the other machine'), true);
  assert.equal(runLocalFault('The attached files sit in that run folder only'), true);
  assert.equal(runLocalFault('it needs the live engine'), true);
  assert.equal(runLocalFault('its limit is over 60 minutes'), false);
});

test('a run whose earlier run ended "pictures never reach the other machine" is placed on the other machine, not on this hot one', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'pictures never reach the other machine', far, { at: 'other' });
  assert.equal(failedOn(db, 'T-1#1').has('other'), false);
  assert.equal(mayHere(db, 'T-1#1', far), false);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['other']);
});

test('a place that fails the run for a run-local reason twice, or for any other reason, counts as failed', () => {
  const db = rig();
  failPlace(db, 'T-1#1', 'pictures never reach the other machine', far, { at: 'other' });
  failPlace(db, 'T-1#1', 'pictures never reach the other machine', far, { at: 'other' });
  assert.equal(failedOn(db, 'T-1#1').has('other'), true);
  assert.equal(mayHere(db, 'T-1#1', far), true);
  const db2 = rig();
  failPlace(db2, 'T-1#1', 'its limit is over 60 minutes', far, { at: 'other' });
  assert.equal(mayHere(db2, 'T-1#1', far), true);
});
