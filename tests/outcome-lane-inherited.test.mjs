// An outcome with no stream label of its own takes the lane of the nearest outcome above it that has one. An outcome filed beside its
// source by hand, with no label, is placed by its own repository, not by the lane of its source (the engine's filing carries the label).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { board } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

const L = () => layoutOf([{ id: 'os', slots: 2 }, { id: 'all', catchAll: true, slots: 1 }], 0, []);
const head = (db, id, o = {}) => db.upsertTicket({ id, source: 't', title: id, job: 'review', intent: 'open', ...(['SRC', 'OTHER'].includes(id) ? { labels: ['stream:os'] } : {}), ...o });
const leaf = (db, id, parent) => db.upsertTicket({ id, source: 't', title: id, job: 'build', intent: 'open', parent, outcome: parent });

test('an outcome with no stream label takes the lane of the nearest outcome above it that has one', () => {
  const db = open(':memory:');
  head(db, 'SRC'); head(db, 'MID', { parent: 'SRC' }); leaf(db, 'W-1', 'MID');
  const B = board(db, L());
  assert.equal(B.route(db.ticket('W-1')), 'os');
  assert.equal(B.unplaced(db.ticket('W-1')), false);
});

test('an outcome filed beside its source (no parent) does not take the lane of the source: with no repository it is unplaced', () => {
  const db = open(':memory:');
  head(db, 'SRC'); leaf(db, 'AUD', 'SRC');
  head(db, 'FIX'); head(db, 'REPO', { parent: 'FIX' }); leaf(db, 'W-2', 'REPO');
  db.addEntry({ ticket: 'SRC', kind: 'need', key: 'need:fix:SRC:FIX', body: { kind: 'new-outcome', title: 'Fix', source: 'SRC', outcome: 'FIX' } });
  const B = board(db, L());
  assert.equal(B.route(db.ticket('W-2')), 'all');
  assert.equal(B.unplaced(db.ticket('W-2')), true);
});

test('an outcome with no lane above it and no source still falls to the catch-all lane and is unplaced', () => {
  const db = open(':memory:');
  head(db, 'LOOSE'); leaf(db, 'W-3', 'LOOSE');
  const B = board(db, L());
  assert.equal(B.unplaced(db.ticket('W-3')), true);
});
