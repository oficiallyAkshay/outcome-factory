// The outage alarm is read from the held runs, not set by one run and cleared by another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

test('the outage alarm stands while any waiting step has waited out twelve faults, names the count and the fault, and ends when none has', async () => {
  const db = open(':memory:');
  const hold = (id, faults) => {
    db.upsertTicket({ id, source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { retryAt: db.now() + 3.6e6, tries: 0, faults, kind: 'transient', error: 'push 403: no access' });
    db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run(`${id}#1`);
  };
  hold('A-1', 12); hold('B-1', 3);
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] } }, code: { push: () => 'x' } });
  await ctl.tick();
  const [alarm, ...rest] = db.alarms().filter(a => a.key === 'engine:outage');
  assert.equal(rest.length, 0);
  assert.match(alarm.text, /1 run is held/);
  assert.match(alarm.text, /push 403: no access/);
  // A run that passes its step elsewhere does not end it.
  db.raw.prepare(`UPDATE steps SET state='done' WHERE run='B-1#1'`).run();
  await ctl.tick();
  assert.equal(db.alarms().filter(a => a.key === 'engine:outage').length, 1);
  // The held run's own step ends the hold.
  db.raw.prepare(`UPDATE steps SET state='done' WHERE run='A-1#1'`).run();
  await ctl.tick();
  assert.equal(db.alarms().filter(a => a.key === 'engine:outage').length, 0);
});

test('a run held on a lost Claude login raises a plain alarm at once, and it ends when the run leaves the hold', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
  db.setStep('A-1#1', 'build/push', 'waiting', { retryAt: db.now() + 3.6e6, tries: 0, faults: 1, kind: 'transient', error: 'Not logged in · Please run /login' });
  db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run('A-1#1');
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] } }, code: { push: () => 'x' } });
  await ctl.tick();
  assert.equal(db.alarms().find(a => a.key === 'engine:claude-login').text, 'Claude is not signed in. Open Outcome Factory and press Sign in to Claude, or run: outcome-factory claude login');
  assert.equal(db.alarms().filter(a => a.key === 'engine:outage').length, 0);
  db.raw.prepare(`UPDATE steps SET state='done' WHERE run='A-1#1'`).run();
  await ctl.tick();
  assert.equal(db.alarms().filter(a => a.key === 'engine:claude-login').length, 0);
});
