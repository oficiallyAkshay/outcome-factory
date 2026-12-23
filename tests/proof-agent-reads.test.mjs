// `outcome-factory proof agent-reads`: each count on stored rows (src/proof-reads.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { typedCount, unchangedCount, unreadRepeatsCount } from '../src/proof-reads.mjs';

const HOUR = 3_600_000, T0 = Date.UTC(2026, 11, 23, 12);
const every = n => ({ type: 'clock', every: n, unit: 'hours' });
const page = { type: 'web-page', url: 'https://example.test/a', read: 'the count' };
const cmd = { type: 'command', command: 'echo 1', read: 'one number' };
const judged = { type: 'judged-text', text: 'the page is clear', question: 'is it clear?' };
const proof = (source, readOn) => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: every(1), source, readOn });

function world() {
  const clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'G', body: '## Done when\n- Web [web]\n- Cmd [cmd]\n- Judged [judged]' });
  db.setTypedProof('G', 1, proof(page, 'anywhere'));
  db.setTypedProof('G', 2, proof(cmd, 'engine Mac'));
  db.setTypedProof('G', 3, proof(judged, 'anywhere'));
  return { db, clock };
}
const ago = h => T0 - h * HOUR;
const read = (db, line, h, more = {}) => db.addCheckIns('G', line, [{ value: 1, made: ago(h), began: ago(h), ...more }]);

test('typed: agent reads of typed sources, typed lines due, and 1 when code read nothing', () => {
  const { db } = world();
  read(db, 1, 3); read(db, 1, 2); read(db, 3, 1); read(db, 1, 30);
  // two typed reads in 24 hours; the web line is due within the hour (+1); no command line read in 24 hours (+1)
  assert.equal(typedCount(db, 24), 2 + 1 + 1);
  read(db, 2, 1);
  assert.equal(typedCount(db, 24), 2 + 1, 'code read the command line, so there is no extra 1');
});

test('typed: a due line whose last check-in is unread is out of reach and adds nothing', () => {
  const { db } = world();
  read(db, 2, 1);
  db.addCheckIns('G', 1, [{ unread: true, reason: 'the page gave 503', made: ago(1), began: ago(1) }]);
  assert.equal(typedCount(db, 24), 1, 'the unread check-in is one read; the line is not also counted as due');
});

test('unchanged: a judged read that gave the same value, source and words as the one before', () => {
  const { db } = world();
  read(db, 3, 5, { saw: 'clear' }); read(db, 3, 4, { saw: 'clear' }); read(db, 3, 3, { saw: 'clear' }); read(db, 3, 2, { saw: 'unclear' }); read(db, 1, 1);
  assert.equal(unchangedCount(db, 24), 2);
  assert.equal(unchangedCount(db, 2.5), 0, 'the one in the window changed');
});

test('unread repeats: reads sooner than twice the wait, and a repeated cause with no single open fix ticket', () => {
  const { db } = world();
  const down = h => db.addCheckIns('G', 1, [{ unread: true, reason: 'the page gave 503', made: ago(h), began: ago(h) }]);
  down(10); down(9); // a gap of 1 h is under twice the 1 h clock: a sooner read
  down(6);           // a gap of 3 h is on time
  down(5);           // a gap of 1 h is under twice 3 h: a sooner read
  assert.equal(unreadRepeatsCount(db, 24), 2 + 1, 'two sooner reads, and the repeated cause has no open fix ticket');
});
