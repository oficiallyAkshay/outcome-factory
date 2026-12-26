// A lane that is off holds every run, also one that was about to merge: the agent that merges does not start there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { board, mayMove } from '../src/router.mjs';

test('an off lane holds its runs, also one that waits at the check of its merge', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T', source: 's', job: 'build', intent: 'open', repo: 'x' });
  const L = layoutOf([{ id: 'x', key: 'repo', values: ['x'], slots: 1, mode: 'off' }], 1, []);
  const B = board(db, L);
  const t = db.ticket('T');
  assert.equal(mayMove(t, B, L), false, 'an off lane starts and resumes nothing');
  db.startRun({ id: 'r1', ticket: 'T', job: 'build', runbook: { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } });
  db.setPr('r1', 7); db.setStep('r1', 'build/merged', 'waiting', { until: { kind: 'time', at: db.now() + 1000 } });
  assert.equal(mayMove(db.ticket('T'), board(db, L), L), false);
  const live = layoutOf([{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], 1, []);
  assert.equal(mayMove(t, board(db, live), live), true);
});
