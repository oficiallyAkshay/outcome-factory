// Stuck alarms of unrelated tickets carry different cause codes, so they never count together as one recurring cause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { holdFailure, holdCode } from '../src/failure.mjs';
import { bundleOf } from '../src/runner.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
const hold = (db, id, cause, failed) => {
  db.upsertTicket({ id, source: 'local', title: id, job: 'build' });
  assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', runbook: bundleOf({ build }, 'build') }));
  holdFailure(db, { ticket: id, run: `${id}#1`, sid: 'build/make', error: 'x', kind: 'fatal', failed, cause }, cause);
  return db.alarms().find(a => a.key === `engine:stuck:${id}:build/make`);
};

test('held steps with unlike causes raise unlike alarm causes', () => {
  const db = open(':memory:');
  const a = hold(db, 'S-1', 'The push guard refused the branch because its new commits hold a key, and a key is never pushed');
  const b = hold(db, 'S-2', "The pull request's checks still failed after 2 fix rounds");
  const c = hold(db, 'S-3', 'The step broke 4 times and its run record shows no cause.');
  assert.equal(a.cause, 'engine:stuck:push-key-refused');
  assert.equal(b.cause, 'engine:stuck:checks-failed');
  assert.equal(c.cause, 'engine:stuck:unknown');
  assert.equal(holdCode({ failed: { reason: 'x' } }), 'agent-failed');
  assert.equal(holdCode({}), 'held');
});
