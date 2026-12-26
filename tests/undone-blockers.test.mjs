// A leftover ticket ("Build what X left undone") with no build yet waits for its open source, also one filed before that rule or by a review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { blockUnbuiltLeftovers } from '../src/undone-blockers.mjs';

function setup() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'Outcome', body: 'Goal\n\n## Done when\n- It works', job: 'review', intent: 'open' });
  const add = (id, title, extra = {}) => db.upsertTicket({ id, source: 'test', title, parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 1, ...extra });
  return { db, add, adapters: { tracker: local({ db }) } };
}

test('two unbuilt leftovers of one open source both get it as blocker, on a later tick too', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk');
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), []);
  add('B-2', 'Build what B-1 left undone: x');
  add('B-3', 'Build what B-1 left undone: y');
  assert.deepEqual((await blockUnbuiltLeftovers(db, adapters)).sort(), ['B-2', 'B-3']);
  assert.deepEqual(db.ticket('B-2').blockers, ['B-1']);
  assert.deepEqual(db.ticket('B-3').blockers, ['B-1']);
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), [], 'each source is linked once');
});

test('a leftover with a build, or whose source is done, is left alone; a link taken off stays off', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk'); add('B-2', 'Build what B-1 left undone: x');
  add('B-3', 'Build the rest', { intent: 'closed' }); add('B-4', 'Build what B-3 left undone: y');
  add('B-5', 'Build more'); add('B-6', 'Build what B-5 left undone: z');
  db.startRun({ id: 'B-6#1', ticket: 'B-6', job: 'build' });
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), ['B-2']);
  db.upsertTicket({ id: 'B-2', source: 'test', blockers: [] }, { by: 'engine' });
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), []);
  assert.deepEqual(db.ticket('B-4').blockers ?? [], []);
  assert.deepEqual(db.ticket('B-6').blockers ?? [], []);
});

test('a leftover under another outcome than its source waits by the outcome link, and a failure on one ticket spares the next', async () => {
  const { db, add, adapters } = setup();
  db.upsertTicket({ id: 'O-2', source: 'test', title: 'Other', body: 'Goal\n\n## Done when\n- It works', job: 'review', intent: 'open' });
  add('B-1', 'Build the desk');
  add('B-2', 'Build what B-1 left undone: x', { parent: 'O-2' });
  add('B-3', 'Build what B-1 left undone: y');
  const real = adapters.tracker.block;
  adapters.tracker.block = async (b, id) => { if (id === 'B-3') throw new Error('tracker down'); return real(b, id); };
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), ['B-2']);
  assert.deepEqual(db.ticket('O-2').blockers, ['O-1']);
  adapters.tracker.block = real;
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), ['B-3']);
});
