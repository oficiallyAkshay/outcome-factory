// One place raises a merge-stuck alarm, and one rule clears it: a known cause by its own end, an unknown cause only when its ticket ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { raiseMergeStuck, clearMergeStuck, clearEndedMergeAlarms } from '../src/step-fails.mjs';
import { readFileSync } from 'node:fs';

const mk = () => { const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 'test', job: 'j', outcome: 'a' }); return db; };

test('raiseMergeStuck writes one alarm with the cause of its caller', () => {
  const db = mk();
  raiseMergeStuck(db, 'T-1', 'merge-off', 'pull request 3 has not merged');
  const a = db.alarms('T-1');
  assert.equal(a.length, 1);
  assert.equal(a[0].key, 'merge-stuck:T-1');
  assert.equal(a[0].cause, 'merge-stuck:merge-off');
});

test('steps.mjs raises no merge-stuck alarm of its own', () => {
  const src = readFileSync(new URL('../src/steps.mjs', import.meta.url), 'utf8');
  assert.equal(/db\.alarm\(\{ key: `merge-stuck:/.test(src), false);
});

test('an alarm with an unknown cause stays when a step clears, and goes when its ticket ends', () => {
  const db = mk();
  raiseMergeStuck(db, 'T-1', 'something-new', 'pull request 3 is odd');
  clearMergeStuck(db, 'T-1', ['held']);
  clearMergeStuck(db, 'T-1');
  assert.equal(db.alarms('T-1').length, 1, 'an unknown cause is never cleared by a step');
  db.setIntent('T-1', 'closed', null, { cause: 'test', text: 'x' });
  clearEndedMergeAlarms(db);
  assert.equal(db.alarms('T-1').length, 0);
});

test('a known cause clears when the step names it, and a different known cause stays', () => {
  const db = mk();
  raiseMergeStuck(db, 'T-1', 'behind-base', 'x');
  clearMergeStuck(db, 'T-1', ['held']);
  assert.equal(db.alarms('T-1').length, 1);
  clearMergeStuck(db, 'T-1');
  assert.equal(db.alarms('T-1').length, 0);
});
