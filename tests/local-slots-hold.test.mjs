// With remote slots on, this machine never runs more builds than its local cells (the machine total less the remote slots). A
// waiting run that goes on keeps its step marked waiting until its job starts, and such a run counts as one that only re-checks a
// wait: several runs that went on in one pass each read the same count, so each took the last free cell (seen: 5 local runs of 3,
// three of them within a minute, after the other machine took no job). Every run that goes on now asks goOn (src/place.mjs).
// The jobs here are separate processes that never mark a step, as a live job in its first second: a job in this process marks
// its step before the pass reads the count again, and hides the fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { cells, cellView, goOn } from '../src/place.mjs';
import { remoteOf, DOWN, PLACE } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = id => ({ id, source: 'test', job: 'build', repo: 'x' });
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };

function rig(db, { slots = 2, total = 5 } = {}) {
  const remote = remoteOf({ cmd: ['runner'], slots, repos: [] }), logs = [], dir = mkdtempSync(join(tmpdir(), 'of-slots-'));
  writeFileSync(join(dir, 'job'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 }); // a job that starts and writes nothing
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build }, code: {}, adapters: { agent: { remoteSlots: remote } }, process: { db: join(dir, 'none.db'), engine: join(dir, 'none.mjs'), node: join(dir, 'job') }, log: l => logs.push(l) });
  const run = id => { db.upsertTicket(T(id)); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); return `${id}#1`; };
  // A run held at its make step by a short fault whose retry time is due, that failed on the other machine, so this machine is its
  // next place; `far`: the fault of a job the other machine did not take, which is no failure of the run (the machine was down).
  const waiting = (id, far = false) => {
    const r = run(id);
    db.setStep(r, 'build/make', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: far ? 'the other machine took no job' : 'cannot lock ref', ...(far && { remote: true }), until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    if (!far) db.kvJson(`failedat:${r}`, [{ at: 'other', why: 'its job was refused' }]);
    return r;
  };
  const busyHere = () => cellView(db, { remote, total }).local.filter(Boolean).length;
  const states = ids => ids.map(id => db.run(id).state).sort();
  return { ctl, remote, total, dir, logs, run, waiting, busyHere, states };
}
const end = async w => { await w.ctl.shutdown({ grace: 0 }); rmSync(w.dir, { recursive: true, force: true }); };

test('with 3 local slots and 2 in use, three runs that go on in the same pass leave 3 running and 2 waiting', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db); // 5 in all, 2 remote: 3 local cells
  const ids = [w.run('a1'), w.run('a2'), w.waiting('c1'), w.waiting('c2'), w.waiting('c3')];
  for (let i = 0; i < 20; i++) db.now(); // the retry times pass
  await w.ctl.tick();
  assert.deepEqual(w.states(ids), ['running', 'running', 'running', 'waiting', 'waiting'], w.logs.join('\n'));
  assert.equal(w.busyHere(), 3, 'GET /api/cells shows no more local runs than the local cells');
  assert.equal(w.logs.filter(l => /waits for a free local cell: 3 of 3 in use/.test(l)).length, 2, w.logs.join('\n'));
  // The next pass, with that job still starting, starts none.
  await w.ctl.tick();
  assert.deepEqual(w.states(ids), ['running', 'running', 'running', 'waiting', 'waiting']);
  // A cell frees: one more goes on, and only one.
  assert.ok(db.moveRun(ids[0], ['running'], 'done'));
  await w.ctl.tick();
  assert.deepEqual(w.states(ids), ['done', 'running', 'running', 'running', 'waiting']);
  assert.equal(w.busyHere(), 3);
  await end(w);
});

test('a job the other machine does not take waits for the other machine, and takes no free local slot', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, { slots: 2, total: 3 }); // 1 local cell
  db.kv(DOWN, db.now() + 1_000_000); // the other machine takes no new run for a while
  const a = w.run('a1'); // holds the one local cell
  const back = [w.waiting('f1', true), w.waiting('f2', true)]; // their jobs were not taken: no place, the retry is due at once
  for (let i = 0; i < 20; i++) db.now();
  await w.ctl.tick();
  assert.deepEqual(w.states(back), ['waiting', 'waiting'], 'neither goes on here');
  assert.equal(w.busyHere(), 1);
  // The cell frees: a machine that is down is no failure of the run, so both still wait for it.
  assert.ok(db.moveRun(a, ['running'], 'done'));
  await w.ctl.tick();
  assert.deepEqual(w.states(back), ['waiting', 'waiting'], w.logs.join('\n'));
  assert.equal(w.busyHere(), 0, 'the free local cell stays free');
  assert.deepEqual(back.map(id => db.kv(`${PLACE}${id}`)), [null, null], 'neither was placed on the machine that is held');
  // The hold ends: both go to the other machine.
  db.kvDelete(DOWN);
  await w.ctl.tick();
  assert.deepEqual(back.map(id => db.kv(`${PLACE}${id}`)), ['remote', 'remote'], w.logs.join('\n'));
  await end(w);
});

test('goOn asks, moves and counts in one transaction; a lowered setting stops nothing and starts nothing', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, { slots: 2, total: 4 }); // 2 local cells
  const at = { remote: w.remote, total: w.total };
  const a = w.run('a1'), c = w.waiting('c1'), d = w.waiting('d1');
  const go = id => () => db.moveRun(id, ['waiting'], 'running', { keepStage: true });
  assert.equal(goOn(db, db.run(c), at, go(c)), true);
  assert.equal(cells(db).local.length, 2, 'the run counts at once, before its job marks its step');
  assert.equal(goOn(db, db.run(d), at, go(d)), false);
  assert.equal(db.run(d).state, 'waiting', 'a run with no local cell is not moved');
  // A move that fails takes no cell.
  assert.ok(db.moveRun(a, ['running'], 'done'));
  assert.equal(goOn(db, db.run(d), at, () => false), false);
  assert.equal(cells(db).local.length, 1);
  // A run placed on the other machine asks for no local cell.
  const b = w.run('b1');
  db.kv(`${PLACE}${d}`, 'remote');
  assert.equal(goOn(db, db.run(d), at, go(d)), true);
  assert.deepEqual([cells(db).local.length, cells(db).remote.length], [2, 1]);
  // The owner lowers the setting to 1 local cell: both local runs stay, and nothing more goes on here.
  const lower = { remote: w.remote, total: 3 }, e = w.waiting('e1');
  assert.equal(goOn(db, db.run(e), lower, go(e)), false);
  assert.deepEqual([db.run(b).state, db.run(c).state], ['running', 'running']);
  // A run that ended, and one whose job marked its step, leave no count behind.
  db.setStep(c, 'build/make', 'running');
  db.setStep(d, 'build/make', 'running');
  assert.ok(db.moveRun(b, ['running'], 'done'));
  assert.deepEqual([cells(db).local.length, cells(db).remote.length], [1, 1]);
  assert.equal(db.kvKeys('cell:goes:').length, 0, 'no mark outlives the pass it covers');
  rmSync(w.dir, { recursive: true, force: true });
});
