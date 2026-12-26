// An interrupted run whose save outlasts the call limit raises no saved alarm: the stop stays unsaved and the sweep saves it again with
// its own back-off (src/controller.mjs saveKept, saveAfterStops). A save that fails for another reason still raises the alarm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { filed } from './fixtures/filed.mjs';

const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
function rig(save) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' });
  filed(db, 'T-1');
  const ctl = createController(db, { lanes: [{ id: 'x', catchAll: true, slots: 1 }], slots: 1, policy: { callTimeout: 40 }, runbooks: { review: REVIEW }, adapters: { agent: { save, finish: async () => null } } });
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  db.moveRun('R-1', ['running'], 'interrupted');
  return { db, ctl };
}

test('a save that outlasts the call limit raises no saved alarm', async () => {
  const { db, ctl } = rig(() => new Promise(() => {}));
  await ctl.tick(); await ctl.settle();
  assert.equal(db.alarms().some(a => a.key === 'saved:R-1'), false);
});

test('a save that fails for another reason still raises the saved alarm', async () => {
  const { db, ctl } = rig(async () => { throw new Error('disk gone'); });
  await ctl.tick(); await ctl.settle();
  assert.ok(db.alarms().some(a => a.key === 'saved:R-1'));
});
