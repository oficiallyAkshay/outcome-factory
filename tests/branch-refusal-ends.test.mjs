// A refusal of the branch is over once the branch has another head, or once its rewrite is made: the run is offered that place again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { failPlace, moveOn, offerAgain, placesLeft, failedAt } from '../adapters/agent/cells.mjs';
import { REWRITE_WHY } from '../adapters/agent/remote.mjs';

const far = { slots: 1, has: { here: [], other: [], cells: [] } };
const rig = () => { const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', title: 't' }); db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }); return db; };
const refuse = (db, more = {}, why = 'the push screen refused the branch') => failPlace(db, 'T-1#1', why, far, { at: 'other', ...more });

test('a refusal stays while the branch has the same head', () => {
  const db = rig();
  refuse(db, { head: 'aaa111' });
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'aaa111' }), []);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
});

test('a new head lifts the refusal and the run is offered the other Mac again', () => {
  const db = rig();
  refuse(db, { head: 'aaa111' });
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'bbb222' }), ['other']);
  assert.deepEqual(failedAt(db, 'T-1#1'), []);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['other']);
});

test('the head given to moveOn is kept with the refusal and lifts it the same way', () => {
  const db = rig();
  moveOn(db, 'T-1#1', 'edits that no commit holds', far, { at: 'other', head: 'aaa111' });
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'aaa111' }), []);
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'bbb222' }), ['other']);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['other']);
});

test('a refusal that kept no head stays on a new head', () => {
  const db = rig();
  refuse(db);
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'bbb222' }), []);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
});

test('a rewrite refusal is lifted only once no rewrite is due', () => {
  const db = rig();
  refuse(db, { head: 'aaa111' }, REWRITE_WHY);
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'bbb222', rewrite: true }), [], 'a new head is not the rewrite');
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'aaa111', rewrite: false }), [], 'a job rewrote the branch by itself: the step runs here first');
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'bbb222', rewrite: false }), ['other']);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['other']);
});

test('a rewrite the engine asked for ends when it is made, with no head on record', () => {
  const db = rig();
  refuse(db, {}, REWRITE_WHY);
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'aaa111', rewrite: true }), []);
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'aaa111', rewrite: false }), ['other']);
});

test('a branch that still holds refused text is not offered again, whatever its head', () => {
  const db = rig();
  refuse(db, { head: 'aaa111', screened: true });
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'bbb222', clean: false }), []);
  assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'bbb222', clean: true }), ['other']);
});

test('a failure on this machine is never lifted', () => {
  for (const why of ['it broke', REWRITE_WHY]) {
    const db = rig();
    refuse(db, { head: 'aaa111' });
    failPlace(db, 'T-1#1', why, far, { at: 'here', head: 'aaa111' });
    assert.deepEqual(offerAgain(db, 'T-1#1', { head: 'bbb222', rewrite: false }), ['other']);
    assert.deepEqual(failedAt(db, 'T-1#1').map(f => f.at), ['here']);
  }
});

test('with no head known nothing is lifted', () => {
  const db = rig();
  refuse(db, { head: 'aaa111' });
  for (const head of [null, undefined, '']) assert.deepEqual(offerAgain(db, 'T-1#1', { head }), []);
  assert.deepEqual(placesLeft(db, 'T-1#1', far), ['here']);
});
