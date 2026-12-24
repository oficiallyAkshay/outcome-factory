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

test('typed: agent reads of typed sources, a judged line that was typed, and 1 when code read nothing', () => {
  const { db } = world();
  read(db, 3, 3, { source: 'judged-text the page is clear' }); read(db, 1, 30);
  assert.equal(typedCount(db, 24), 1, 'no code read in 24 hours: the extra 1; a judged read of its own words is no typed read');
  read(db, 1, 1);
  assert.equal(typedCount(db, 24), 0, 'code read the web line, and a typed source is never an agent read');
  read(db, 3, 2, { source: 'web-page https://example.test/a' }); read(db, 3, 1, { source: 'command echo 1 number on engine Mac' });
  assert.equal(typedCount(db, 24), 2, 'a proof moved from a typed source to judged-text counts one for each agent read');
  assert.equal(typedCount(db, 1.5), 1, 'only the read inside the window');
});

test('typed: a check-in with agent words on a proof code can read is an agent read', () => {
  const { db } = world();
  read(db, 1, 3); read(db, 1, 2, { saw: 'the page shows 3' }); read(db, 2, 1, { saw: '' }); read(db, 2, 30, { saw: 'old' });
  assert.equal(typedCount(db, 24), 1, 'one read with words in the window; code read, so no extra 1');
});

test('typed: an unread check-in on a due typed line is not an agent read', () => {
  const { db } = world();
  read(db, 2, 1);
  db.addCheckIns('G', 1, [{ unread: true, reason: 'the page gave 503', made: ago(1), began: ago(1) }]);
  assert.equal(typedCount(db, 24), 0, 'code read the source and could not: no agent read, and the board is not idle');
});

test('unchanged: a judged read that gave the same value, source and words as the one before', () => {
  const { db } = world();
  read(db, 3, 5, { saw: 'clear' }); read(db, 3, 4, { saw: 'clear' }); read(db, 3, 3, { saw: 'clear' }); read(db, 3, 2, { saw: 'unclear' }); read(db, 1, 1);
  assert.equal(unchangedCount(db, 24), 2);
  assert.equal(unchangedCount(db, 2.5), 0, 'the one in the window changed');
});

test('unread repeats: reads sooner than twice the wait, and a repeated cause with no single open fix ticket', () => {
  const { db } = world();
  const down = h => db.addCheckIns('G', 3, [{ unread: true, reason: 'the page gave 503', made: ago(h), began: ago(h) }]);
  down(10); down(9); // a gap of 1 h is under twice the 1 h clock (the judged line): a sooner read
  down(6);           // a gap of 3 h is on time
  down(5);           // a gap of 1 h is under twice 3 h: a sooner read
  assert.equal(unreadRepeatsCount(db, 24), 2 + 1, 'two sooner reads, and the repeated cause has no open fix ticket');
});
