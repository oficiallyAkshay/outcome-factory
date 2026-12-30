import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { pendingPicks } from '../src/filing.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { withKey } from '../src/stage.mjs';

// The model read of the copy check (src/audit-copy.mjs): every pair of tickets of these tests is two faults.
const TWO_FAULTS = { complete: async () => JSON.stringify({ same: false, why: 'A test read.' }) };

function world() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'TOP', source: 's', title: 'Audits', job: 'review', intent: 'open' });
  for (const id of ['A1', 'A2']) {
    db.upsertTicket({ id, source: 's', title: id, parent: 'TOP', job: 'build', intent: 'open', repo: 'x' });
    db.addEntry({ ticket: id, kind: 'pick', key: `picked:${id}:1`, body: { ticket: id, round: 1, title: id, answer: 'yes', repo: 'x', findings: [{ key: `${id}-f`, title: `Fix of ${id}`, body: `Body of ${id}`, repo: 'x' }] } });
  }
  return db;
}
const apply = (db, outputs) => builtins({ tracker: local({ db }), agent: TWO_FAULTS }).code['outcome.apply']({ db, run: 'TOP#1', ticket: db.ticket('TOP'), step: {}, outputs });

test('with no plan from the review, every answered pick gets its own ticket', async () => {
  const db = world();
  await apply(db, { filing: { only: true, picks: pendingPicks(db, 'TOP') }, review: { status: 'done', result: 'r', verdict: 'files', files: [] } });
  const titles = db.tickets().map(t => withKey(t.title, null));
  assert.ok(titles.includes('Fix of A1') && titles.includes('Fix of A2'), titles.join(' | '));
});

test('a pick marked filed with no plan is still pending', () => {
  const db = world();
  db.addEntry({ ticket: 'A2', kind: 'need', key: 'need:pick:A2:1', body: { kind: 'new-outcome', title: 'H', source: 'A2', answer: null, outcome: 'H' } });
  assert.deepEqual(pendingPicks(db, 'TOP').map(p => p.ticket), ['A1', 'A2']);
});

test('a review files nothing when tickets were added while it ran', async () => {
  const db = world();
  await apply(db, { children: [{ id: 'A1' }], review: { status: 'done', result: 'r', verdict: 'more', tickets: [{ title: 'Again', body: 'b' }] } });
  assert.ok(!db.tickets().some(t => t.title === 'Again'));
});
