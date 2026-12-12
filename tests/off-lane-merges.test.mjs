// A run whose pull request is armed to merge goes on in a lane that is off, as it does behind a stop sign: it starts no new work,
// it only reads the merge and closes its ticket. OSS-2293 waited four hours on a merged pull request after its lane was turned off
// (2026-12-12). Any other run of an off lane still stays where it is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { board, mayMove } from '../src/router.mjs';

test('an off lane holds its runs, except one whose pull request is armed to merge', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T', source: 's', job: 'build', intent: 'open', repo: 'x' });
  const L = layoutOf([{ id: 'x', key: 'repo', values: ['x'], slots: 1, mode: 'off' }], 1, []);
  const B = board(db, L);
  const t = db.ticket('T');
  assert.equal(mayMove(t, B, L), false, 'an off lane starts and resumes nothing');
  assert.equal(mayMove(t, B, L, { merging: true }), true, 'a run that only waits for its merge goes on');
  const live = layoutOf([{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], 1, []);
  assert.equal(mayMove(t, board(db, live), live), true);
});
