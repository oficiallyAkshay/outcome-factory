// A waiting run that goes back to work asks the start plan for a slot with the same free places as the start pass (src/router.mjs fits,
// src/place.mjs seats): a ready ticket with no free place uses no slot, and the waiting run is asked for the place it holds (live,
// 2026-12-23: 11 tickets that ran only here took the one free slot on paper while a slot of the other machine stood empty).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };

// The repository list places nothing. Local cells: total less remote slots (1).
function rig(db, remoteSlots, total) {
  const lanes = [{ id: 'near', slots: 20, rank: 2 }, { id: 'far', slots: 20, rank: 1 }]; // streams by label share the machine total
  const pushes = [];
  const remote = remoteOf({ cmd: ['runner'], slots: remoteSlots, repos: ['far'] });
  const code = { make: () => new Promise(() => {}), push: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; } };
  const ctl = createController(db, { lanes, slots: total, runbooks: { build }, code, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const run = (id, repo) => { db.upsertTicket({ id, source: 'test', job: 'build', repo, labels: [`stream:${repo}`] }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: repo, ttl: 60_000, runbook: build })); return `${id}#1`; };
  const waiting = (id, repo, place) => {
    const r = run(id, repo);
    if (place === 'stays') db.kvJson(`failedat:${r}`, [{ at: 'other', why: 'its job was refused' }]); else if (place) db.kv(`${PLACE}${r}`, place);
    db.setStep(r, 'build/make', 'done', { status: 'done' });
    db.setStep(r, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    for (let i = 0; i < 20; i++) db.now();
    return r;
  };
  const ready = (id, repo) => db.upsertTicket({ id, source: 'test', job: 'build', repo, outcome: `o-${repo}`, labels: [`stream:${repo}`] });
  const until = async fn => { const end = Date.now() + 3000; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };
  return { ctl, pushes, run, waiting, ready, until };
}

test('with this machine full and a slot free on the other, a waiting run placed there goes on before 11 new tickets of its stream', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2, 3); // 1 local cell, 2 remote cells
  w.run('l1', 'near'); // the local cell is full
  const r = w.waiting('f1', 'far', 'remote');
  for (let i = 1; i <= 11; i++) w.ready(`n${i}`, 'far');
  await w.ctl.tick();
  assert.ok(await w.until(() => w.pushes.includes('f1')), 'the waiting run went on');
  assert.notEqual(db.run(r).state, 'waiting');
  const started = Array.from({ length: 11 }, (_, i) => db.runsOf(`n${i + 1}`)).flat();
  assert.ok(started.length <= 1, 'one remote cell was left for the tickets');
  assert.ok(started.every(x => db.kv(`${PLACE}${x.id}`) === 'remote'), 'and none started here'); // their builds never end: no settle
});

test('a waiting run that failed on the other machine keeps waiting on this full machine', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2, 3);
  w.run('l1', 'near');
  const r = w.waiting('f1', 'far', 'stays');
  for (let i = 1; i <= 11; i++) w.ready(`n${i}`, 'near');
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting');
  assert.deepEqual(w.pushes, []);
});

test('a higher ready ticket that may take the free slot on the other machine still goes first', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 1, 2); // 1 local cell, 1 remote cell
  w.run('l1', 'near');
  const r = w.waiting('f1', 'far', 'remote');
  db.upsertTicket({ id: 'u1', source: 'test', job: 'build', repo: 'far', outcome: 'o-far', labels: ['stream:near'] });
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting', 'the waiting run gives way');
  assert.ok(await w.until(() => db.runsOf('u1').length === 1), 'the ready ticket took the remote slot');
});
