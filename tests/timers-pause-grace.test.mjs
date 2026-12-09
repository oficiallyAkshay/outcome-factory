// A paused engine and a clock-jump grace window must not arm a 0 ms timer; a stop waits for the periodic chains.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { tracker } from '../src/drain.mjs';
import { restartEngine } from '../src/restart.mjs';

test('a paused controller lists no failed-event retry, so the timer does not spin at 0 ms', () => {
  let t = 2_000_000;
  const db = open(':memory:', { now: () => t });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: {} });
  db.addEvent({ key: 'e1', source: 'test', type: 'note', payload: {} });
  db.failEvent('e1');
  t += 60_000; // the retry time is long past
  ctl.configure({ paused: true });
  assert.equal(ctl.nextDue(), null, 'paused, the tick reads no event');
  ctl.configure({ paused: false });
  assert.equal(ctl.nextDue(), 0);
});

test('a paused controller lists no expired running claim', () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: 60_000, runbooks: {} });
  db.upsertTicket({ id: 'T-1', source: 'x', title: 't', job: 'b', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'b', lane: 'm', ttl: 60_000, owner: 'other' });
  t += 120_000;
  assert.equal(ctl.nextDue(), 0);
  ctl.configure({ paused: true });
  assert.equal(ctl.nextDue(), null);
});

test('inside the clock-jump grace window an expired claim is due when the window ends, not now', async () => {
  let wall = 1_000_000, mono = 0;
  const db = open(':memory:', { now: () => wall });
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'other' });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: 60_000, log() {}, mono: () => mono, runbooks: { build: { id: 'build', steps: [] } }, code: {} });
  try {
    await ctl.tick();
    wall += 300_000; mono += 30_000; // sleep
    await ctl.tick(); // opens the grace window of one ttl
    const due = ctl.nextDue();
    assert.ok(due > 0 && due <= 61_000, `due ${due}: the window holds the claim for one ttl`);
  } finally { await ctl.shutdown?.({ grace: 100 }); }
});

test('a stop waits for a periodic chain that is mid-flight, bounded, and skips the named one', async () => {
  const w = tracker();
  let done = false;
  const slow = w.track('learn', () => new Promise(ok => setTimeout(() => { done = true; ok(); }, 50)));
  const p = slow();
  assert.equal(await w.drain({ ms: 5_000 }), true);
  assert.equal(done, true);
  await p;
  const stuck = w.track('update', () => new Promise(() => {}));
  stuck();
  assert.equal(await w.drain({ ms: 5_000, except: ['update'] }), true, 'the caller own chain is not waited for');
  assert.equal(await w.drain({ ms: 30 }), false, 'a chain that never ends is cut at the bound');
});

test('a restart drains the periodic work before it closes the database', async () => {
  const order = [];
  await restartEngine({ sched: { close() {} }, api: { close: ok => ok() }, ctl: { handoff: async () => ({ handed: [] }) }, db: { close: () => order.push('close') },
    release() {}, version: '1', log() {}, err() {}, supervised: '1', drain: async () => { await new Promise(r => setTimeout(r, 10)); order.push('drain'); }, exit() {} });
  assert.deepEqual(order, ['drain', 'close']);
});

test('a lapsed running claim is not due while the disk is short, since tick resumes nothing then', () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: 60_000, runbooks: {}, disk: () => 0 });
  db.upsertTicket({ id: 'T-1', source: 'x', title: 't', job: 'b', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'b', lane: 'm', ttl: 60_000, owner: 'other' });
  t += 120_000;
  assert.equal(ctl.nextDue(), null);
});

test('a waiting run with no held step that the planner does not pick is not due', () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: 60_000, runbooks: {}, disk: () => 2 ** 40 });
  db.upsertTicket({ id: 'T-1', source: 'x', title: 't', job: 'b', intent: 'cancelled' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'b', lane: 'm', ttl: 60_000, owner: 'other' });
  db.moveRun('T-1#1', ['running'], 'waiting');
  assert.equal(ctl.nextDue(), null);
});
