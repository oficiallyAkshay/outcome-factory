// A run that keeps its place on this machine and finds no free local cell is kept in `lacking` (src/controller.mjs mayGo says 'cell'),
// so a slot that frees up after the walk goes to it, not to a new build. Live, 2026-12-23: two built runs waited while new builds took slots.
import { recordNeed } from '../src/needs.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE, STAYWHY } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = (id, more = {}) => ({ id, source: 'test', job: 'build', repo: 'x', outcome: 'o1', ...more });
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] });
const age = db => { for (let i = 0; i < 20; i++) db.now(); };

function rig(db, total, guard) {
  const code = { make: () => ({ ok: true }), push: () => ({ ok: true }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build }, code, guard, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const stays = id => {
    db.upsertTicket(T(id));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    db.setStep(`${id}#1`, 'build/make', 'done', { status: 'done' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
    db.kv(`${STAYWHY}${id}#1`, 'it stays on this machine'); // it keeps its place on this machine
    return `${id}#1`;
  };
  const fresh = (id, more = {}) => { db.upsertTicket(T(id, more)); recordNeed(db, id, ['signed-in-browser'], { why: 'a step needs the Mac screen' }); };
  const holder = id => {
    db.upsertTicket(T(id));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    return `${id}#1`;
  };
  return { ctl, stays, fresh, holder };
}
const freeing = runs => { let done = false; return () => { if (!done) { done = true; for (const r of runs) assert.ok(rigDb.moveRun(r, ['running'], 'cancelled')); } return null; }; };
let rigDb;

test('a run that keeps its place here and found no cell gets the slot freed after the walk, not a new build', async () => {
  const db = rigDb = open(':memory:', { now: clock() });
  let free = () => null;
  const w = rig(db, 3, () => free());
  const held = w.holder('h1');
  const r = w.stays('w1');
  w.fresh('n1');
  free = freeing([held]);
  age(db);
  await w.ctl.tick();
  assert.equal(db.runsOf('n1').length, 0, 'the new build did not take the slot');
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'running', 'the waiting run takes it on the next pass');
  assert.equal(db.runsOf('n1').length, 0);
});

test('an Urgent new build still takes the freed slot', async () => {
  const db = rigDb = open(':memory:', { now: clock() });
  let free = () => null;
  const w = rig(db, 3, () => free());
  const held = w.holder('h1');
  const r = w.stays('w1');
  w.fresh('u1', { priority: 1 });
  free = freeing([held]);
  age(db);
  await w.ctl.tick();
  assert.equal(db.runsOf('u1').length, 1);
  assert.equal(db.run(r).state, 'waiting');
});

test('after a restart with two waiting runs and two ready builds, the waiting runs get the two free slots', async () => {
  const db = rigDb = open(':memory:', { now: clock() });
  const w1 = rig(db, 4);
  const a = w1.stays('w1'), b = w1.stays('w2');
  w1.fresh('n1'); w1.fresh('n2');
  age(db);
  const w = rig(db, 4); // a new engine on the same database
  await w.ctl.tick();
  assert.equal(db.run(a).state, 'running');
  assert.equal(db.run(b).state, 'running');
  assert.equal(db.runsOf('n1').length + db.runsOf('n2').length, 0, 'no new build took a slot');
});
