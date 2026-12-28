// A ticket withdrawn again and again raises one alarm (a pause does not count: it stops every ticket).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController, WITHDRAWN_ALARM } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

function factory() {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters);
  const ctl = createController(db, { lanes: [{ id: 'rest', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] } }, code, waits, adapters, minFreeGb: 0, disk: () => 1e12 });
  return { db, ctl };
}
const alarms = db => db.alarms().filter(a => a.key.startsWith('withdrawn:'));

test('a ticket withdrawn the set count of times raises one alarm, and not before', async () => {
  const { db, ctl } = factory();
  db.upsertTicket({ id: 'W1', source: 'local', title: 'W1', job: 'build', intent: 'open', blockers: [] });
  for (let i = 1; i <= WITHDRAWN_ALARM + 2; i++) {
    await ctl.tick();
    const run = db.runsIn('running')[0];
    assert.ok(run, `a run runs on lap ${i}`);
    // The owner's order changes: an urgent ticket takes the only cell, so the withdraw plan stops the run by order (a blocker would not count).
    db.upsertTicket({ id: 'U', source: 'local', title: 'U', job: 'build', intent: 'open', priority: 1, blockers: [] });
    await ctl.tick();
    assert.equal(db.run(run.id).end_reason, 'withdrawn', 'the run is withdrawn');
    assert.equal(alarms(db).length, i >= WITHDRAWN_ALARM ? 1 : 0, `lap ${i}`);
    db.upsertTicket({ id: 'U', source: 'local', title: 'U', job: 'build', intent: 'cancelled', blockers: [] });
    db.moveRun(run.id, ['cancelling'], 'cancelled');
    db.moveRun(run.id, ['cancelled'], 'cancelled');
    for (const r of db.runsIn('running')) db.moveRun(r.id, ['running'], 'cancelled');
  }
  assert.equal(alarms(db)[0].count, 1, 'raised once');
});

test('the alarm recovers once the stops age out of the window', async () => {
  const { db, ctl } = factory();
  db.upsertTicket({ id: 'W2', source: 'local', title: 'W2', job: 'build', intent: 'open', blockers: [] });
  db.alarm({ key: 'withdrawn:W2', ticket: 'W2', text: 'old' });
  assert.equal(alarms(db).length, 1);
  await ctl.tick();
  assert.equal(alarms(db).length, 0, 'no stop in the window: the alarm is cleared');
});
