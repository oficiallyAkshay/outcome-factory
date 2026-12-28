// A slot that frees up after the walk over the waiting runs goes to a run that waits for one, not to a new build (src/controller.mjs
// `lacking`), and an Urgent waiting run is walked first. Live, 2026-12-23: a new build took the slot while three waiting runs stood in line.
import { recordNeed } from '../src/needs.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = (id, more = {}) => ({ id, source: 'test', job: 'build', repo: 'x', outcome: 'o1', ...more });
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }), total = 3; // 2 remote cells, 1 local cell

function rig(db, guard) {
  const code = { make: () => ({ ok: true }), push: () => ({ ok: true }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build }, code, guard, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const waiting = (id, more = {}) => {
    db.upsertTicket(T(id, more));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    db.setStep(`${id}#1`, 'build/make', 'done', { status: 'done' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
    recordNeed(db, id, ['signed-in-browser'], { why: 'its step needs the Mac screen' });
    return `${id}#1`;
  };
  const hereOnly = (id, more = {}) => { db.upsertTicket(T(id, more)); recordNeed(db, id, ['signed-in-browser'], { why: 'a step needs the Mac screen' }); };
  // A run that holds the one local cell: the test ends it in the middle of the tick, after the walk.
  const holder = id => {
    db.upsertTicket(T(id));
    recordNeed(db, id, ['signed-in-browser'], { why: 'a step needs the Mac screen' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    return `${id}#1`;
  };
  return { ctl, waiting, hereOnly, holder };
}
const age = db => { for (let i = 0; i < 20; i++) db.now(); };

function freeing(db, run) {
  let done = false;
  return () => { if (!done) { done = true; assert.ok(db.moveRun(run, ['running'], 'cancelled')); } return null; };
}

test('a slot freed between the walk and the start pass goes to the waiting run, not to the new build', async () => {
  const db = open(':memory:', { now: clock() });
  let free = () => null;
  const w = rig(db, () => free());
  const held = w.holder('h1');
  const r = w.waiting('w1');
  w.hereOnly('n1');
  free = freeing(db, held);
  age(db);
  await w.ctl.tick();
  assert.equal(db.runsOf('n1').length, 0, 'the new build did not take the slot');
  assert.equal(db.run(r).state, 'waiting');
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'running', 'the waiting run has the slot on the next tick');
  assert.equal(db.runsOf('n1').length, 0);
});

test('an Urgent new build that runs only here still goes before a waiting run that is not urgent', async () => {
  const db = open(':memory:', { now: clock() });
  let free = () => null;
  const w = rig(db, () => free());
  const held = w.holder('h1');
  const r = w.waiting('w1');
  w.hereOnly('u1', { priority: 1 });
  free = freeing(db, held);
  age(db);
  await w.ctl.tick();
  assert.equal(db.runsOf('u1').length, 1, 'the Urgent build took the slot');
  assert.equal(db.run(r).state, 'waiting');
});

test('an Urgent waiting run goes before an older one that is not urgent', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  const older = w.waiting('w1');
  const urgent = w.waiting('w2', { priority: 1 });
  age(db);
  await w.ctl.tick();
  assert.equal(db.run(urgent).state, 'running', 'the Urgent run took the one local slot');
  assert.equal(db.run(older).state, 'waiting');
});
