// A run that failed on the other places goes on only on this machine; with no free local cell it is kept in `lacking` (src/controller.mjs
// mayGo says 'cell'), so a slot that frees up after the walk goes to it. A new build failed nowhere, so it never takes a local slot while
// the other machine is in the settings: it goes there. Live, 2026-12-23: two built runs waited while new builds took slots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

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
    db.kvJson(`failedat:${id}#1`, [{ at: 'other', why: 'it needs the Mac screen' }]); // only this machine is left to it
    return `${id}#1`;
  };
  const fresh = (id, more = {}) => { db.upsertTicket(T(id, more)); };
  const holder = id => {
    db.upsertTicket(T(id));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    return `${id}#1`;
  };
  return { ctl, stays, fresh, holder };
}
const away = (db, id) => db.runsOf(id).every(r => db.kv(`${PLACE}${r.id}`) === 'remote');
const freeing = runs => { let done = false; return () => { if (!done) { done = true; for (const r of runs) assert.ok(rigDb.moveRun(r, ['running'], 'cancelled')); } return null; }; };
let rigDb;

test('a run that only this machine is left to gets the slot freed after the walk, not a new build', async () => {
  const db = rigDb = open(':memory:', { now: clock() });
  let free = () => null;
  const w = rig(db, 3, () => free());
  const held = w.holder('h1');
  const r = w.stays('w1');
  w.fresh('n1');
  free = freeing([held]);
  age(db);
  await w.ctl.tick();
  assert.ok(away(db, 'n1'), 'the new build did not take the local slot');
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'running', 'the waiting run takes it');
});

test('an Urgent new build goes to the other machine, and the waiting run takes the freed slot', async () => {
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
  assert.ok(away(db, 'u1'));
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'running');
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
  assert.ok(away(db, 'n1') && away(db, 'n2'), 'no new build took a local slot');
});
