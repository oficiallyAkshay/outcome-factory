// A free local slot goes by the owner's order over ready tickets and runs that go on together (src/router.mjs hereFirst, src/place.mjs
// roomHere). A new ticket takes a local slot only when the settings hold no other place (here: remote slots 0); then an urgent ticket
// comes before a run that is not urgent, and equal priority lets the run that goes on go first. With the other machine in the settings
// a new ticket waits for it, and a run that failed there takes the local slot. Live, 2026-12-23: an urgent ticket that ran only on the
// engine machine lost each free local slot to runs that came back from another machine or from a retry.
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
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }), total = 3; // 2 remote cells, 1 local cell
const none = remoteOf({ cmd: ['runner'], slots: 0, repos: ['x'] }); // no other place: 1 local cell of total 1
const failedOther = (db, run) => db.kvJson(`failedat:${run}`, [{ at: 'other', why: 'its step needs the Mac screen' }]);

function rig(db, { far = none, slots = 1 } = {}) {
  const pushes = [];
  const code = { make: () => ({ ok: true }), push: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; } };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots }], slots, runbooks: { build }, code, adapters: { agent: { remoteSlots: far } }, log: () => {} });
  const waiting = id => {
    db.upsertTicket(T(id));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    db.setStep(`${id}#1`, 'build/make', 'done', { status: 'done' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
    failedOther(db, `${id}#1`); // only this machine is left to it, when the other machine is in the settings
    return `${id}#1`;
  };
  const hereOnly = (id, more = {}) => { db.upsertTicket(T(id, more)); };
  return { ctl, waiting, hereOnly };
}
const age = db => { for (let i = 0; i < 20; i++) db.now(); };

test('no other place and one free local slot: an urgent ticket goes before three runs that go on and are not urgent', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  const runs = ['w1', 'w2', 'w3'].map(w.waiting);
  w.hereOnly('u1', { priority: 1 });
  age(db);
  await w.ctl.tick();
  assert.equal(db.runsOf('u1').length, 1, 'the urgent ticket took the slot');
  assert.deepEqual(runs.map(r => db.run(r).state), ['waiting', 'waiting', 'waiting']);
  await w.ctl.settle();
});

test('equal priority: the run that goes on takes the slot, not the ready ticket', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  const r = w.waiting('w1');
  w.hereOnly('n1');
  age(db);
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'running', 'the run that goes on has the slot');
  assert.equal(db.runsOf('n1').length, 0);
  // Both urgent: the run that goes on still first.
  const db2 = open(':memory:', { now: clock() });
  const v = rig(db2);
  db2.upsertTicket(T('w1', { priority: 1 }));
  const r2 = v.waiting('w1');
  v.hereOnly('u1', { priority: 1 });
  age(db2);
  await v.ctl.tick();
  assert.equal(db2.run(r2).state, 'running');
  assert.equal(db2.runsOf('u1').length, 0);
});

test('with the other machine full a new ticket waits for it, and a run that failed there takes the local slot', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, { far: remote, slots: total });
  // The first is new and may run on the other machine, but its cells are full; the second failed there, so this machine is next.
  db.upsertTicket(T('a1', { rank: 5 }));
  const h = w.waiting('h1');
  // Fill the two remote cells with runs placed there.
  for (const id of ['f1', 'f2']) { db.upsertTicket(T(id)); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); db.kv(`place:${id}#1`, 'remote'); }
  age(db);
  await w.ctl.tick();
  assert.notEqual(db.run(h).state, 'waiting', 'the run that failed on the other machine took the local slot');
  assert.equal(db.runsOf('a1').length, 0, 'the new ticket waits for the other machine');
  await w.ctl.settle();
});

// Live, 2026-12-24: 2 of 3 local cells in use, a waiting run left the third to an urgent ticket that runs only here, and that ticket
// left it to the waiting run: the cell stayed empty for 20 minutes. The urgent ticket here is urgent only because it holds back an
// Urgent one (src/router.mjs lift), so the waiting run was not behind it by priority.
test('a free local cell is filled within two passes when an urgent ticket and a waiting run each leave it to the other', async () => {
  const db = open(':memory:', { now: clock() });
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 3 }], slots: 3, runbooks: { build }, code: { make: () => ({ ok: true }), push: () => ({ ok: true }) }, adapters: { agent: { remoteSlots: none } }, log: () => {} });
  for (const id of ['f1', 'f2']) { db.upsertTicket(T(id)); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); } // 2 of 3 local cells
  db.upsertTicket(T('w1'));
  assert.ok(db.startRun({ id: 'w1#1', ticket: 'w1', job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
  db.setStep('w1#1', 'build/make', 'done', { status: 'done' });
  db.setStep('w1#1', 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 5 } });
  assert.ok(db.moveRun('w1#1', ['running'], 'waiting'));
  db.upsertTicket(T('u1'));
  db.upsertTicket(T('p1', { priority: 1, blockers: ['u1'] })); // u1 is urgent because it holds back p1
  age(db);
  await ctl.tick();
  age(db);
  await ctl.tick();
  const filled = db.run('w1#1').state === 'running' || db.runsOf('u1').length === 1;
  assert.ok(filled, 'the third local cell is not left empty');
  await ctl.settle();
});

// Live, 2026-12-24: the other machine was held, 2 of 3 local slots were free, and 10 runs waited. The plan refused each waiting run behind
// ready tickets of a higher stream, and those tickets left the slots to the waiting runs, so nothing started.
test('a waiting run that failed on the other machine takes the free slot before ready tickets of a higher stream', async () => {
  const db = open(':memory:', { now: clock() });
  const ctl = createController(db, { lanes: [{ id: 'high', key: 'repo', values: ['h'], slots: 3 }, { id: 'low', key: 'repo', values: ['x'], slots: 3 }], slots: 3, runbooks: { build }, code: { make: () => ({ ok: true }), push: () => ({ ok: true }) }, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  for (const id of ['f1', 'f2']) { db.upsertTicket(T(id)); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'low', ttl: 60_000, runbook: build })); db.kv(`${PLACE}${id}#1`, 'remote'); } // no free cell on the other machine
  db.upsertTicket(T('w1'));
  assert.ok(db.startRun({ id: 'w1#1', ticket: 'w1', job: 'build', lane: 'low', ttl: 60_000, runbook: build }));
  db.setStep('w1#1', 'build/make', 'done', { status: 'done' });
  db.setStep('w1#1', 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 5 } });
  assert.ok(db.moveRun('w1#1', ['running'], 'waiting'));
  failedOther(db, 'w1#1');
  for (const id of ['r1', 'r2']) db.upsertTicket(T(id, { repo: 'h', outcome: 'o2' }));
  age(db);
  await ctl.tick();
  assert.notEqual(db.run('w1#1').state, 'waiting', 'the waiting run went on');
  await ctl.settle();
});
