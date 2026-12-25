// A run that comes back from a wait on the other machine takes a remote cell only while one is free and the machine is under its
// guard, as a new pick does (src/place.mjs seats, src/controller.mjs mayGo). Live, 2026-12-23: '4 of 2 remote' in the placement log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { roomFar } from '../src/place.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };

function rig(db, remoteSlots, total) {
  const lanes = [{ id: 'far', slots: 20, rank: 1 }];
  const pushes = [];
  const remote = remoteOf({ cmd: ['runner'], slots: remoteSlots, repos: ['far'] });
  const code = { make: () => new Promise(() => {}), push: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; } };
  const ctl = createController(db, { lanes, slots: total, runbooks: { build }, code, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const run = (id, place) => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'far', labels: ['stream:far'] }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'far', ttl: 60_000, runbook: build })); if (place) db.kv(`${PLACE}${id}#1`, place); return `${id}#1`; };
  const waiting = id => {
    const r = run(id, 'remote');
    db.setStep(r, 'build/make', 'done', { status: 'done' });
    db.setStep(r, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    for (let i = 0; i < 20; i++) db.now();
    return r;
  };
  return { ctl, pushes, run, waiting };
}

test('a waiting run placed on the other machine stays waiting while both remote cells hold other runs', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2, 4);
  w.run('f1', 'remote'); w.run('f2', 'remote');
  const r = w.waiting('f3');
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting');
  assert.deepEqual(w.pushes, []);
});

test('two waiting runs on the other machine with one free remote cell: one goes on, one waits', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2, 4);
  w.run('f1', 'remote');
  const a = w.waiting('f2'), b = w.waiting('f3');
  await w.ctl.tick();
  assert.equal([a, b].filter(r => db.run(r).state === 'waiting').length, 1);
});

test('an interrupted run placed on the other machine does not go on while both remote cells hold other runs', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2, 4);
  w.run('f1', 'remote'); w.run('f2', 'remote');
  const r = w.run('f3', 'remote');
  db.setStep(r, 'build/make', 'running', {});
  assert.ok(db.moveRun(r, ['running'], 'interrupted'));
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'interrupted');
});

test('roomFar: a free remote cell and a meter under its guard, only for a run placed there', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 1, 3);
  const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['far'] });
  w.run('f1', 'remote');
  const r = { id: w.waiting('x'), job: 'build' };
  assert.equal(roomFar(db, r, { remote }), false, 'the one remote cell is in use');
  assert.equal(roomFar(db, { id: 'y#1', job: 'build' }, { remote }), true, 'a run with no place there is not asked');
  db.kvDelete(`${PLACE}f1#1`);
  assert.equal(roomFar(db, r, { remote }), true);
  assert.equal(roomFar(db, r, { remote, held: 'load' }), false, 'over the guard');
  assert.equal(roomFar(db, r, { remote, remoteCap: 0 }), false, 'cut by heat');
});
