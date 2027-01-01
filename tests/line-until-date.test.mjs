// A line that runs until a date ("Rounds keep running until 2027-12-19") is never met before it: the proof mark and a review both
// keep it at wait (src/due.mjs heldUntil), and a line closed early goes back to wait by itself (src/proof-watch.mjs proofLooks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proveLines, proofLooks, closeMet } from '../src/proof-watch.mjs';
import { heldUntil } from '../src/due.mjs';
import { judgedRows, shapeFaults } from '../src/watch.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
import { countProofs } from '../src/proof-read.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { local } from '../adapters/tracker/local.mjs';

const DAY = 86_400_000, T0 = Date.UTC(2026, 11, 23, 4);
const BODY = '## Done when\n- Rounds keep running until 2027-12-19 [rounds]';

function world() {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Rounds', body: BODY });
  db.setTypedProof('G', 1, typedProof({ target: { comparison: '>=', number: 3, unit: 'count' } }));
  db.judgeLines('G', 'r0', [{ line: 1, state: 'wait', next: T0, value: '0', method: 'desk' }]);
  return { db, clock, adapters: { tracker: local({ db }) } };
}
const check = (db, value, adapters) => countProofs(db, 'G#proof-1', db.ticket('G'), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value }] } }, adapters);

test('heldUntil reads "until <date>" and holds only before the end of that day', () => {
  const t = 'Rounds keep running until 2027-12-19';
  assert.equal(heldUntil(t, T0), Date.UTC(2027, 11, 19, 23, 59, 59, 999));
  assert.equal(heldUntil(t, Date.UTC(2027, 11, 20)), null);
  assert.equal(heldUntil('Ship by 2027-12-19', T0), null);
  assert.equal(heldUntil(null, T0), null);
});

test('a met check-in keeps an until-date line at wait before its date, and meets it after', async () => {
  const { db, clock, adapters } = world();
  await check(db, 5, adapters);
  await proveLines(db, 'G');
  assert.equal(db.lines('G')[0].mark.state, 'waiting');
  assert.deepEqual(closeMet(db, 'G', 'r1'), []);
  assert.equal(db.lines('G')[0].state, 'wait');
  clock.now = Date.UTC(2027, 11, 21);
  await check(db, 5, adapters);
  await proveLines(db, 'G');
  assert.equal(db.lines('G')[0].mark.state, 'met');
  assert.equal(db.lines('G')[0].state, 'met');
});

test('a line closed early goes back to wait on the tick', async () => {
  const { db, adapters } = world();
  db.judgeLines('G', 'r1', [{ line: 1, state: 'met', value: '5', evidence: 'its proof met its target (x)' }]);
  assert.equal(db.lines('G')[0].state, 'met');
  await proofLooks(db, adapters);
  assert.notEqual(db.lines('G')[0].state, 'met');
  assert.equal(db.lines('G')[0].mark.state, 'waiting');
});

test('a review that answers wait on such an outcome is accepted, and a met answer is stored as wait', () => {
  const { db } = world();
  // Old data: an outcome from before lines got their own proof (src/line-proof.mjs), so its line has none and a review judges it.
  db.upsertTicket({ id: 'H', source: 's', job: 'review', intent: 'open', title: 'Plain', created: 0, body: '## Done when\n- Rounds keep running until 2027-12-19' });
  const r = { verdict: 'wait', lines: [{ line: 1, result: 'wait', next: 60, value: '1', method: 'count' }] };
  assert.deepEqual(shapeFaults(r, 1, db.lines('H')), []);
  const [row] = judgedRows({ lines: [{ line: 1, result: 'met', value: '1', method: 'count' }] }, db.lines('H'), T0, DEFAULT_POLICY, new Map(), T0);
  assert.equal(row.state, 'wait');
  assert.ok(row.next > T0);
});
