// A hold of a failed step ends once its cause was answered or fixed, or the engine itself stopped the step after the hold.
// A restart with none of these keeps the hold, and a new version starts a stored hold whose cause is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { heldUntil, recordHandled } from '../src/step-fails.mjs';
import { mendWaits, time } from '../src/until.mjs';

const SID = 'build/make';
const BASE = 60_000;
function world() {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.tick = ms => { t += ms; };
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  recordHandled(db, { ticket: 'S-1', sid: SID }, 'hold');
  db.tick(1000);
  return db;
}
const held = db => heldUntil(db, 'S-1', SID, BASE) > db.now();

test('a hold with nothing after it keeps waiting', () => {
  assert.equal(held(world()), true);
});

test('the owner answering a question of the ticket ends the hold', () => {
  const db = world();
  db.addEntry({ ticket: 'S-1', kind: 'answer', round: 1, key: 'a:S-1:1', body: { choice: 'Yes', text: '' } });
  assert.equal(held(db), false);
});

test('an answer the engine decided does not end the hold', () => {
  const db = world();
  db.addEntry({ ticket: 'S-1', kind: 'answer', round: 1, key: 'a:S-1:1', body: { choice: 'x', note: 'closed by the engine' } });
  assert.equal(held(db), true);
});

test('a blocker filed after the hold ends it once it is done', () => {
  const db = world();
  db.upsertTicket({ id: 'B-1', source: 'local', title: 'B-1', job: 'build' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', blockers: ['B-1'] });
  assert.equal(held(db), true, 'the blocker is still open');
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', blockers: ['B-1'], closedBlockers: ['B-1'] });
  assert.equal(held(db), false);
});

test('a step that started again and was stopped by an engine restart ends the hold; a failure of its own does not', () => {
  const db = world();
  db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] } });
  const id = db.tryOpen({ run: 'S-1#1', step: SID, ticket: 'S-1', machine: 'engine Mac' });
  db.tryEnd(id, 'failed', 'its own fault');
  assert.equal(held(db), true, 'its own failure keeps the hold');
  const id2 = db.tryOpen({ run: 'S-1#1', step: SID, ticket: 'S-1', machine: 'engine Mac' });
  db.tryEnd(id2, 'restart', 'the engine restarted');
  assert.equal(held(db), false);
});

test('a stored hold wait whose cause is gone starts again after an update, and one whose cause stands stays', () => {
  const db = world();
  db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] } });
  db.setStep('S-1#1', SID, 'waiting', { held: 'hold', until: time(db.now() + 3600_000) });
  db.moveRun('S-1#1', ['running'], 'waiting');
  const holdGone = (ticket, sid) => !held(db) && ticket === 'S-1' && sid === SID;
  let r = mendWaits(db, { version: '9.9', holdGone });
  assert.deepEqual(r.rerun, [], 'a hold whose cause stands stays');
  db.addEntry({ ticket: 'S-1', kind: 'answer', round: 1, key: 'a:S-1:1', body: { choice: 'Yes', text: '' } });
  db.meta('engine-version', '9.8');
  r = mendWaits(db, { version: '9.9', holdGone });
  assert.deepEqual(r.rerun, ['S-1#1']);
  assert.ok(db.waitingStep('S-1#1').output.until.at <= db.now());
});
