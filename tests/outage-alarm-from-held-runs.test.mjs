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
    db.setStep(`${id}#1`, 'build/push', 'waiting', { retryAt: db.now() + 3.6e6, tries: 0, faults, kind: 'transient', error: 'push 403: no access', until: { kind: 'time', at: db.now() + 3.6e6 } });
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

test('runs held by a failing GitHub token pool command raise no outage alarm: the pool has its own', async () => {
  const db = open(':memory:');
  const hold = (id, faults) => {
    db.upsertTicket({ id, source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { retryAt: db.now() + 3.6e6, tries: 0, faults, kind: 'transient', error: 'the GitHub token pool command `lend github-reads` failed (exit 3)', until: { kind: 'time', at: db.now() + 3.6e6 } });
    db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run(`${id}#1`);
  };
  hold('A-1', 12); hold('B-1', 20);
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] } }, code: { push: () => 'x' } });
  await ctl.tick();
  assert.equal(db.alarms().filter(a => a.key === 'engine:outage').length, 0);
});

test('a run held on a lost Claude login raises a plain alarm at once, and it ends when the run leaves the hold', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
  db.setStep('A-1#1', 'build/push', 'waiting', { retryAt: db.now() + 3.6e6, tries: 0, faults: 1, kind: 'transient', error: 'Not logged in · Please run /login', until: { kind: 'time', at: db.now() + 3.6e6 } });
  db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run('A-1#1');
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] } }, code: { push: () => 'x' } });
  await ctl.tick();
  assert.equal(db.alarms().find(a => a.key === 'engine:claude-login').text, 'Claude is not signed in. Open Outcome Factory and press Sign in to Claude, or run: outcome-factory claude login');
  assert.equal(db.alarms().filter(a => a.key === 'engine:outage').length, 0);
  db.raw.prepare(`UPDATE steps SET state='done' WHERE run='A-1#1'`).run();
  await ctl.tick();
  assert.equal(db.alarms().filter(a => a.key === 'engine:claude-login').length, 0);
});

test('a typed lost login or an empty credit balance raises its own alarm at once, whatever the error words', async () => {
  const db = open(':memory:');
  const hold = (id, output) => {
    db.upsertTicket({ id, source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { retryAt: db.now() + 3.6e6, tries: 0, faults: 1, kind: 'transient', ...output, until: { kind: 'time', at: db.now() + 3.6e6 } });
    db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run(`${id}#1`);
  };
  hold('A-1', { error: 'agent stopped: success: API Error', auth: true });
  hold('B-1', { error: 'agent stopped: success: x', credit: true });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] } }, code: { push: () => 'x' } });
  await ctl.tick();
  assert.match(db.alarms().find(a => a.key === 'engine:claude-login').text, /^Claude is not signed in/);
  assert.equal(db.alarms().find(a => a.key === 'engine:claude-credit').text, 'Your Anthropic credit balance is empty. Add credit, or sign in with your Claude plan.');
  db.raw.prepare(`UPDATE steps SET state='done'`).run();
  await ctl.tick();
  assert.deepEqual(db.alarms().filter(a => a.key.startsWith('engine:claude')), []);
});

test('the outage alarm is raised once while the same fault holds, though its count and retry time change', async () => {
  const db = open(':memory:');
  const hold = (id, error) => {
    db.upsertTicket({ id, source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { retryAt: db.now() + 3.6e6, tries: 0, faults: 12, kind: 'transient', error, until: { kind: 'time', at: db.now() + 3.6e6 } });
    db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run(`${id}#1`);
  };
  hold('A-1', 'pull requests go out one at a time: the next try is at 01:37 UTC.');
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] } }, code: { push: () => 'x' } });
  await ctl.tick();
  hold('B-1', 'pull requests go out one at a time: the next try is at 01:38 UTC.');
  db.raw.prepare(`UPDATE steps SET output=json_set(output,'$.error','pull requests go out one at a time: the next try is at 01:39 UTC.') WHERE run='A-1#1'`).run();
  await ctl.tick();
  assert.equal(db.alarmed('engine:outage').count, 1);
});

test('runs waiting for a turn to open a pull request raise no outage alarm: a turn is no fault', async () => {
  const db = open(':memory:');
  const hold = (id, error) => {
    db.upsertTicket({ id, source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { retryAt: db.now() + 3.6e6, tries: 0, faults: 14, kind: 'transient', error, until: { kind: 'time', at: db.now() + 3.6e6 } });
    db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run(`${id}#1`);
  };
  hold('A-1', 'New pull requests go out one at a time, so GitHub does not refuse them: the next try is at 03:09 UTC.');
  hold('B-1', 'GitHub takes no new pull requests for now: the next try is at 03:10 UTC.');
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] } }, code: { push: () => 'x' } });
  await ctl.tick();
  assert.equal(db.alarms().filter(a => a.key === 'engine:outage').length, 0);
});
