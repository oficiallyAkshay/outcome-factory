// A run that loses its burst cell, and several runs that come back from a wait in one tick, take a remote cell only while one is
// free (src/place.mjs roomFar, seats). Live, 2026-12-23: 'leaves burst:<cell>: the cell is gone ... so it goes remote', '4 of 2 remote'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { cells, roomFar, goOn } from '../src/place.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };

function rig(db, remoteSlots, total) {
  const lanes = [{ id: 'far', slots: 20, rank: 1 }];
  const remote = remoteOf({ cmd: ['runner'], slots: remoteSlots, repos: ['far'] });
  const code = { make: () => new Promise(() => {}), push: () => new Promise(() => {}) };
  const ctl = createController(db, { lanes, slots: total, runbooks: { build }, code, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const run = (id, place) => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'far', labels: ['stream:far'] }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'far', ttl: 60_000, runbook: build })); if (place) db.kv(`${PLACE}${id}#1`, place); return `${id}#1`; };
  const interrupted = (id, place) => { const r = run(id, place); db.setStep(r, 'build/make', 'running', {}); assert.ok(db.moveRun(r, ['running'], 'interrupted')); return r; };
  return { ctl, run, interrupted, remote };
}

test('a run whose burst cell is gone does not take a remote cell when both are in use', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2, 4);
  w.run('f1', 'remote'); w.run('f2', 'remote');
  const r = w.interrupted('f3', 'burst:gone');
  await w.ctl.tick();
  assert.ok(cells(db).remote.length <= 2, `remote cells in use: ${cells(db).remote.length}`);
  assert.notEqual(db.kv(`${PLACE}${r}`), 'remote');
});

test('goOn refuses a run that is about to take a remote seat when none is free, also with no place set yet', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 1, 3);
  w.run('f1', 'remote');
  const r = { id: w.interrupted('x'), job: 'build' };
  assert.equal(roomFar(db, r, { remote: w.remote }, 'remote'), false);
  assert.equal(goOn(db, r, { remote: w.remote, total: 3 }, () => true, true, 'remote'), false);
  assert.equal(goOn(db, r, { remote: w.remote, total: 3 }, () => true, true, 'burst'), true);
});

test('goOn counts the remote seat it gives, so the next run in the same tick sees it taken', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2, 4);
  const a = { id: w.interrupted('a'), job: 'build' }, b = { id: w.interrupted('b'), job: 'build' }, c = { id: w.interrupted('c'), job: 'build' };
  const at = { remote: w.remote, total: 4 };
  const took = [a, b, c].map(r => goOn(db, r, at, () => db.moveRun(r.id, ['interrupted'], 'running'), true, 'remote'));
  assert.deepEqual(took, [true, true, false]);
  assert.equal(cells(db).remote.length, 2);
});
