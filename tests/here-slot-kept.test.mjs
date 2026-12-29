// Proof checks and reviews (HERE_JOBS) and builds that may run only here share the local slots. Builds that failed on the other
// places once held every local slot while about 40 checks were due, and none started (live, 2026-12-28). While one kind waits and none
// of it works here, the other kind leaves one local slot free: every path that takes a local slot reads the same marks (src/here-wait.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { roomHere, placeRun, goOn, hereUse, hereWait, localKeep, reviewKeep } from '../src/place.mjs';
import { markHereWait, clearHereWait, HERE_LAST } from '../src/here-wait.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] }, review = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const L = { total: 5, lanes: [{ id: 'x', slots: 5 }], pools: [] };

// 5 slots, 2 of them remote: 3 local. Other jobs run only here.
function rig(db, { slots = 2, total = 5 } = {}) {
  const remote = remoteOf({ cmd: ['runner'], slots, repos: [] }), at = { remote, total, L: { ...L, total } };
  const start = (id, job = 'build') => { db.upsertTicket({ id, source: 'test', job, repo: 'x' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job, lane: 'x', ttl: 60_000, runbook: job === 'build' ? build : review })); return db.run(`${id}#1`); };
  // A run that waits to go on and failed on the other place, so the rule leaves it this machine.
  const waiting = id => { const r = start(id); db.setStep(r.id, 'build/make', 'waiting', { until: { kind: 'time', at: 0 } }); assert.ok(db.moveRun(r.id, ['running'], 'waiting')); db.kvJson(`failedat:${r.id}`, [{ at: 'other', why: 'refused' }]); return db.run(r.id); };
  return { remote, at, start, waiting, ticket: id => db.ticket(id) };
}

test('a build that resumes leaves one local slot to a proof check that waits and no check works here', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  w.start('a'); w.start('b'); // 2 of 3 local slots
  const c = w.waiting('c');
  assert.equal(roomHere(db, c, w.at), true, 'no check waits: the build takes the free slot');
  markHereWait(db, 'here');
  assert.equal(roomHere(db, c, w.at), false, 'a check waits: the last slot stays free');
  assert.equal(goOn(db, c, w.at, () => true), false, 'goOn asks the same');
  w.start('chk', 'review'); // a review works here: the wait is no longer unserved
  assert.equal(localKeep(db, 3).build, 0);
  clearHereWait(db, 'here');
});

test('a build or design that restarts after failing on the other places leaves the slot too: its pick finds no place', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  w.start('a'); w.start('b');
  const c = w.waiting('c'); // failed on the other machine
  db.kvJson(`failedat:${c.id}`, [{ at: 'other', why: 'refused' }, { at: 'cells', why: 'refused' }]);
  const opts = { remote: w.remote, total: 5, run: c.id }, t = w.ticket('c');
  assert.equal(placeRun(db, t, opts), 'local', 'the rule leaves it this machine and a slot is free');
  markHereWait(db, 'here');
  assert.equal(placeRun(db, t, opts), null, 'a check waits: the last local slot is kept for it');
  assert.equal(placeRun(db, { id: 'r', source: 'test', job: 'review', repo: 'x' }, opts), 'local', 'a review may take it');
});

test('with remote slots off the same slot is kept', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  w.start('a'); w.start('b');
  const t = { id: 'n', source: 'test', job: 'build', repo: 'x' };
  assert.equal(placeRun(db, t, { remote: null, total: 3 }), 'local');
  markHereWait(db, 'here');
  assert.equal(placeRun(db, t, { remote: null, total: 3 }), null);
  assert.equal(roomHere(db, w.waiting('c'), { remote: null, total: 3 }), false);
});

test('checks and reviews leave one local slot to a build that waits and no build works here', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  w.start('r1', 'review'); w.start('r2', 'review'); // 2 of 3 local slots, both reviews
  const use = () => hereUse(db, w.at);
  assert.equal(hereWait(use(), 'x'), null, 'no build waits: a check takes the free slot');
  markHereWait(db, 'builds');
  assert.match(hereWait(use(), 'x'), /kept for a build/);
  const chk = w.start('r3', 'review'); // takes the last slot only if allowed: it is a run already, so ask as a run that goes on
  db.moveRun(chk.id, ['running'], 'interrupted');
  assert.equal(roomHere(db, db.run(chk.id), w.at), false);
  w.start('b'); // a build works here now: the wait is served
  db.moveRun(`b#1`, ['running'], 'cancelled', { reason: 'test' });
  assert.equal(localKeep(db, 3).here, 1);
});

test('one local slot: the two kinds take turns, neither starves', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, { slots: 2, total: 3 }); // 1 local slot, free
  const b = w.waiting('b');
  markHereWait(db, 'here'); markHereWait(db, 'builds');
  db.kv(HERE_LAST, 'build');
  assert.deepEqual(localKeep(db, 1), { build: 1, here: 0 }, 'a build took it last: a check goes first');
  assert.equal(roomHere(db, b, w.at), false);
  db.kv(HERE_LAST, 'here');
  assert.deepEqual(localKeep(db, 1), { build: 0, here: 1 }, 'a check took it last: the build goes first');
  assert.equal(roomHere(db, b, w.at), true);
  assert.equal(goOn(db, b, w.at, () => true), true);
  assert.equal(db.kv(HERE_LAST), 'build', 'the start is remembered');
});

test('with 0 local slots, or none waiting, nothing is kept', () => {
  const db = open(':memory:', { now: clock() });
  markHereWait(db, 'here');
  assert.deepEqual(localKeep(db, 0), { build: 0, here: 0 });
  clearHereWait(db, 'here');
  assert.deepEqual(localKeep(db, 3), { build: 0, here: 0 });
});

test('a mark ends after its time, so a wait that is gone keeps no slot', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  markHereWait(db, 'here');
  assert.equal(localKeep(db, 3).build, 1);
  t += 4 * 60_000;
  assert.equal(localKeep(db, 3).build, 0);
});

test('a tick lets no build into the last local slot while a check waits (the mark of an earlier tick, or before a restart), and ends the mark when none waits', async () => {
  const db = open(':memory:', { now: clock() });
  const dir = mkdtempSync(join(tmpdir(), 'of-here-'));
  writeFileSync(join(dir, 'job'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: [] });
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 5 }], slots: 5, runbooks: { build }, code: {}, adapters: { agent: { remoteSlots: remote } }, process: { db: join(dir, 'none.db'), engine: join(dir, 'none.mjs') } });
  const w = rig(db);
  w.start('a'); w.start('b');
  const c = w.waiting('c');
  db.setStep(c.id, 'build/make', 'waiting', { retryAt: db.now() - 1, tries: 0, faults: 1, kind: 'transient', error: 'cannot lock ref', until: { kind: 'time', at: db.now() - 1 } });
  markHereWait(db, 'here'); // a check waited in the last tick: the engine restarted since
  for (let i = 0; i < 20; i++) db.now();
  await ctl.tick();
  assert.equal(db.run(c.id).state, 'waiting', 'the build leaves the free slot');
  assert.equal(db.kv('herewait:here'), null, 'no check waits now, so the mark ends in the same tick');
  await ctl.tick();
  assert.equal(db.run(c.id).state, 'running', 'with no check waiting the build goes on');
  await ctl.shutdown({ grace: 0 });
  rmSync(dir, { recursive: true, force: true });
});

// A review goes before a proof check: checks start first and are far more, so a waiting review could never get a slot.
test('a proof check leaves the last local slot to a review that waits and no review works here; an owner-asked check may take it', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  w.start('a'); w.start('b'); // 2 of 3 local slots, builds
  const use = () => hereUse(db, w.at);
  assert.equal(hereWait(use(), 'x', { check: true }), null, 'no review waits: a check takes the free slot');
  markHereWait(db, 'reviews');
  assert.equal(reviewKeep(db, 3), 1);
  assert.match(hereWait(use(), 'x', { check: true }), /kept for a review that waits/);
  assert.equal(hereWait(use(), 'x'), null, 'a review (or a run that goes on) is no check: it takes the slot');
  assert.equal(hereWait(use(), 'x', { check: false }), null, 'a check the owner asked for takes it too');
  assert.equal(hereWait(use(), 'x', { check: true, ignoreKeep: true }), null, 'a kept slot is no wait of its own');
  db.moveRun('b#1', ['running'], 'cancelled', { reason: 'test' });
  db.moveRun('b#1', ['running'], 'cancelled', { reason: 'test' });
  w.start('r1', 'review'); // a review works here: the wait is served
  assert.equal(reviewKeep(db, 3), 0);
  assert.equal(hereWait(use(), 'x', { check: true }), null);
  clearHereWait(db, 'reviews');
});

test('with one local slot a waiting review goes before a check, and the mark ends after its time', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const w = rig(db, { slots: 2, total: 3 }); // 1 local slot, free
  assert.equal(hereWait(hereUse(db, w.at), 'x', { check: true }), null);
  markHereWait(db, 'reviews');
  assert.match(hereWait(hereUse(db, w.at), 'x', { check: true }), /kept for a review/);
  assert.equal(hereWait(hereUse(db, w.at), 'x'), null, 'the review takes it');
  t += 4 * 60_000;
  assert.equal(reviewKeep(db, 1), 0, 'a mark that is not renewed keeps nothing');
  assert.equal(hereWait(hereUse(db, w.at), 'x', { check: true }), null);
});

test('a tick marks a review that waits for this machine, and ends the mark when none waits', async () => {
  const db = open(':memory:', { now: clock() });
  const held = { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] }, remote = remoteOf({ cmd: ['runner'], slots: 2, repos: [] });
  for (const id of ['B-1', 'B-2', 'B-3']) {
    db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x', intent: 'open', title: id, blockers: [] });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'main', ttl: 60_000, runbook: held })); // the 3 local slots
  }
  db.upsertTicket({ id: 'O-1', source: 'test', job: 'review', intent: 'open', title: 'O', blockers: [] });
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 5 }], slots: 5, runbooks: { build: held, review }, code: { hold: () => new Promise(() => {}) }, waits: { never: async () => false }, adapters: { agent: { remoteSlots: remote } } });
  await ctl.tick();
  assert.notEqual(db.kv('herewait:reviews'), null, 'the review waits for a slot of this machine alone');
  assert.equal(db.runsOf('O-1').length, 0, 'it did not start');
  db.moveRun('B-3#1', ['running'], 'cancelled', { reason: 'test' }); // a slot is free: the review goes on
  await ctl.tick();
  assert.equal(db.kv('herewait:reviews'), null, 'no review waits for the machine now: the mark ends in the tick');
  await ctl.shutdown({ grace: 0 });
});
