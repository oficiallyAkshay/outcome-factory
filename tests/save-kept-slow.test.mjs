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

test('a save that fails for another reason raises the saved alarm at its third failure', async () => {
  let at = 1_800_000_000_000;
  const db = open(':memory:', { now: () => at });
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' });
  filed(db, 'T-1');
  const ctl = createController(db, { lanes: [{ id: 'x', catchAll: true, slots: 1 }], slots: 1, runbooks: { review: REVIEW }, adapters: { agent: { save: async () => { throw new Error('disk gone'); }, finish: async () => null } } });
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  db.moveRun('R-1', ['running'], 'interrupted');
  db.cutRun('R-1', 'step-limit');
  await ctl.tick(); await ctl.settle();
  assert.equal(db.alarms().some(a => a.key === 'saved:R-1'), false);
  for (let i = 0; i < 6; i++) { at += 3_600_000; await ctl.tick(); await ctl.settle(); await new Promise(r => setTimeout(r, 30)); }
  assert.ok(db.alarms().some(a => a.key === 'saved:R-1'));
});

test('a later save of a stop clears the saved alarm an earlier failed save raised', async () => {
  let fail = true, at = 1_800_000_000_000;
  const db = open(':memory:', { now: () => at });
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' });
  filed(db, 'T-1');
  const save = async () => { if (fail) throw new Error('disk gone'); return { head: 'abc', files: [], leftOut: [], kept: null, commits: ['abc'], whole: true }; };
  const ctl = createController(db, { lanes: [{ id: 'x', catchAll: true, slots: 1 }], slots: 1, runbooks: { review: REVIEW }, adapters: { agent: { save, finish: async () => null } } });
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  db.moveRun('R-1', ['running'], 'interrupted');
  db.cutRun('R-1', 'step-limit');
  for (let i = 0; i < 3; i++) { at += 3_600_000; await ctl.tick(); await ctl.settle(); await new Promise(r => setTimeout(r, 30)); }
  assert.ok(db.alarms().some(a => a.key === 'saved:R-1'));
  fail = false;
  for (let i = 0; i < 6 && db.alarms().some(a => a.key === 'saved:R-1'); i++) { at += 3_600_000; await ctl.tick(); await ctl.settle(); await new Promise(r => setTimeout(r, 30)); }
  assert.equal(db.alarms().some(a => a.key === 'saved:R-1'), false);
});

test('a saved alarm of a run whose ticket is over, or whose stop has a saved entry, is cleared; one of an open ticket stays', async () => {
  const db = open(':memory:');
  for (const id of ['T-1', 'T-2', 'T-3']) { db.upsertTicket({ id, source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' }); filed(db, id); }
  const ctl = createController(db, { lanes: [{ id: 'x', catchAll: true, slots: 1 }], slots: 1, runbooks: { review: REVIEW }, adapters: { agent: { save: async () => { throw new Error('push refused'); }, finish: async () => null } } });
  for (const [r, t] of [['R-1', 'T-1'], ['R-2', 'T-2'], ['R-3', 'T-3']]) {
    db.startRun({ id: r, ticket: t, job: 'review', lane: 'x' });
    db.moveRun(r, ['running'], 'interrupted');
    db.alarm({ key: `saved:${r}`, ticket: t, text: `${t}: the work of a stopped run could not be saved whole` });
  }
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'closed', title: 'Goal', body: '## Done when\n- It works\n' });
  db.addEntry({ ticket: 'T-2', kind: 'saved', key: 'saved:R-2:1', body: { run: 'R-2', whole: false, head: null, files: [], leftOut: [], commits: [] } });
  await ctl.tick(); await ctl.settle();
  const up = db.alarms().filter(a => a.key.startsWith('saved:') && a.count > 0).map(a => a.key);
  assert.deepEqual(up, ['saved:R-3']);
});
