// The count of stops whose work was not saved (src/stops-unsaved.mjs): each cut is written apart from the save, and the number rises for each cut with no whole save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { unsavedStops, unsavedCount, selfTest, runSelfTest, selfTestSetting } from '../src/stops-unsaved.mjs';
import { filed } from './fixtures/filed.mjs';

const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
function rig(extra = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' });
  filed(db, 'T-1');
  const ctl = createController(db, { lanes: [{ id: 'x', catchAll: true, slots: 1 }], slots: 1, runbooks: { review: REVIEW }, adapters: { agent: { save: async () => null, finish: async () => null } }, ...extra });
  return { db, ctl };
}
const scratch = () => join(mkdtempSync(join(tmpdir(), 'of-stops-t-')), 'self');
const stoppedKeys = db => db.raw.prepare("SELECT key FROM entries WHERE kind='stopped' ORDER BY rowid").all().map(r => r.key);

const CAUSES = [['order', 'cancelled', { reason: 'withdrawn', by: 'order' }], ['heat', 'cancelling', { reason: 'withdrawn', by: 'heat' }], ['pause', 'cancelling', { reason: 'withdrawn', by: 'pause' }],
  ['sign', 'cancelling', { reason: 'withdrawn', by: 'sign' }], ['blocker', 'cancelling', { reason: 'withdrawn', by: 'blocker' }], ['tracker cancel', 'cancelled', {}]];
for (const [cause, to, how] of CAUSES) {
  test(`a run ended by ${cause} with the save off is counted unsaved`, () => {
    const { db } = rig();
    db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
    assert.ok(db.moveRun('R-1', ['running'], to, how));
    if (to === 'cancelling') assert.ok(db.moveRun('R-1', ['cancelling'], 'cancelled')); // settling the cut writes no second entry
    assert.deepEqual(stoppedKeys(db), ['stopped:R-1']);
    assert.equal(unsavedStops(db, 24), 1);
  });
}

test('a whole save of the stop clears it, a save that was not whole does not, and a second cut needs its own save', () => {
  const { db } = rig();
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  db.moveRun('R-1', ['running'], 'cancelling', { reason: 'withdrawn', by: 'order' });
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-1:1', body: { run: 'R-1', whole: false } });
  assert.equal(unsavedStops(db, 24), 1);
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-1:2', body: { run: 'R-1', whole: true } });
  assert.equal(unsavedStops(db, 24), 0);
});

test('a step time limit and a job that died are cuts; one stop written twice counts once', async () => {
  const { db, ctl } = rig();
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  db.setStep('R-1', 'review/wait', 'running');
  db.cutRun('R-1', 'step-limit');
  assert.equal(db.cutRun('R-1', 'step-limit'), false);
  assert.equal(unsavedStops(db, 24), 1);
  // A job killed with no chance to write: the claim lapses and the next tick finds it.
  db.raw.prepare("UPDATE runs SET claim_until=1 WHERE id='R-1'").run();
  db.raw.prepare("UPDATE entries SET at=at-10 WHERE kind='stopped'").run(); // the first cut is older than the step write that follows
  db.raw.prepare("UPDATE steps SET at=at+1").run();
  await ctl.tick(); await ctl.settle();
  assert.deepEqual(stoppedKeys(db).slice(0, 2), ['stopped:R-1', 'stopped:R-1:2']);
  assert.equal(db.raw.prepare("SELECT json_extract(body,'$.reason') r FROM entries WHERE key='stopped:R-1:2'").get().r, 'engine-killed');
});

test('a card shows an order stop and the old causes, and no other cut', () => {
  const { db } = rig();
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  db.moveRun('R-1', ['running'], 'cancelled', {});
  assert.equal(db.stops().size, 0);
  db.startRun({ id: 'R-2', ticket: 'T-1', job: 'review', lane: 'x' });
  db.moveRun('R-2', ['running'], 'cancelling', { reason: 'withdrawn', by: 'order' });
  assert.equal(db.stops().get('T-1').reason, 'order');
});

test('no stops reads 1 until the test stop ran whole, then 0', async () => {
  const { db } = rig();
  assert.equal(unsavedCount(db, 24), 1);
  const r = await selfTest(db, { scratch: scratch() });
  assert.equal(r.whole, true, r.error);
  assert.equal(unsavedCount(db, 24), 0);
});

test('a test stop leaves no folder, and a leftover of a cut one is removed', async () => {
  const s = scratch();
  assert.equal((await runSelfTest({ scratch: s })).whole, true);
  assert.equal(existsSync(s), false);
});

test('a broken save fails the test stop, raises one alarm and raises the number', async () => {
  const { db } = rig();
  const r = await selfTest(db, { scratch: scratch(), copy: () => { throw new Error('disk full'); } });
  assert.equal(r.whole, false);
  assert.equal(unsavedCount(db, 24), 1);
  await selfTest(db, { scratch: scratch(), copy: () => { throw new Error('disk full'); } });
  assert.equal(db.alarms().filter(a => a.key === 'engine:stops-selftest').length, 1);
  assert.equal(unsavedCount(db, 24), 1);
});

test('a test stop that cannot make its folder counts as not passed', async () => {
  const { db } = rig();
  const file = join(mkdtempSync(join(tmpdir(), 'of-stops-t-')), 'plain'); // a file where a folder must go: mkdir fails with ENOTDIR (a path under /proc spins Node 22's recursive mkdir)
  writeFileSync(file, 'x');
  const r = await selfTest(db, { scratch: join(file, 'self') });
  assert.equal(r.whole, false);
  assert.equal(unsavedCount(db, 24), 1);
});

test('a code step cut by its time limit writes a cut and counts unsaved', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const { db } = rig();
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  const runbook = { id: 'review', steps: [{ id: 'slow', kind: 'code', run: 'slow' }] };
  await runJob(db, { run: 'R-1', runbook, ticket: db.ticket('T-1'), code: { slow: () => new Promise(() => {}) }, policy: { stepTimeout: 30 } }).catch(() => {});
  assert.equal(db.raw.prepare("SELECT json_extract(body,'$.reason') r FROM entries WHERE kind='stopped'").get()?.r, 'step-limit');
  assert.equal(unsavedStops(db, 24), 1);
});

test('the test stop runs unless the config sets selfTest to false', () => {
  assert.equal(selfTestSetting({}), true);
  assert.equal(selfTestSetting(undefined), true);
  assert.equal(selfTestSetting({ selfTest: true }), true);
  assert.equal(selfTestSetting({ selfTest: false }), false);
  assert.deepEqual(selfTestSetting({ selfTest: { scratch: 'x' } }), { scratch: 'x' });
});
