// A check an agent judged carries the time of the merge it read, and a ticket is marked done after its merge: the line still closes on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { stateOf, lockOn } from '../src/proof-watch.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, T0 = Date.UTC(2027, 0, 1, 22, 30);
const judged = typedProof({ target: 'yes', trigger: { type: 'event', event: 'ticket-done' }, source: { type: 'judged-text', text: 'Old scripts are gone', question: 'Are they gone?', evidence: [{ type: 'board-query', query: 'line-work:G:x', select: 'count:tickets' }] } });
// The pull request merges at T0, its ticket is done a minute later, and the check begins `began` minutes after the merge.
function closed(proof, began) {
  const clock = { now: T0 - MIN }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'G', body: '## Done when\n- Old scripts are gone' });
  db.setTypedProof('G', 1, proof);
  clock.now = T0 + MIN;
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'closed', line: 1, title: 'Remove them' });
  clock.now = T0 + 5 * MIN;
  db.addCheckIns('G', 1, [{ value: 1, made: T0, began: T0 + began * MIN }]);
  const l = db.lines('G')[0];
  return stateOf(db, 'G', l, lockOn(db, 'G', l), clock.now);
}

test('a judged check that began after the last ticket was done closes the line, whatever time its evidence has', () => {
  assert.equal(closed(judged, 2).state, 'met');
});

test('a judged check that began before the last ticket was done does not', () => {
  const s = closed(judged, 0.5);
  assert.deepEqual([s.state, s.waitsOn], ['waiting', 'last-check']);
});

test('a reading code made keeps the time of its data', () => {
  const s = closed(typedProof({ target: { comparison: '>=', number: 1, unit: 'count' }, source: { type: 'command', command: 'echo 1', read: 'the count', select: 'number' } }), 2);
  assert.deepEqual([s.state, s.waitsOn], ['waiting', 'last-check']);
});
