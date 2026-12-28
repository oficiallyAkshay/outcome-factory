// With remote slots on, a run that goes on here takes a local cell only while one is free (src/place.mjs roomHere). A waiting run
// and an interrupted run went back to work with no such check, so the local side could hold more runs than the machine total less
// the remote slots (seen: 5 local cells of 3). A run placed on the other machine keeps its place, and a full side stops nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { cellView } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = id => ({ id, source: 'test', job: 'build', repo: 'x' });
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: [] }), total = 3; // 2 remote cells, 1 local cell

function rig(db, { remote: far = remote, total: all = total } = {}) {
  const blocks = new Map(), pushes = [], logs = [];
  const code = {
    make: ctx => new Promise(ok => blocks.set(ctx.ticket.id, () => ok({ ok: true }))),
    push: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; },
  };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: all }], slots: all, runbooks: { build }, code, adapters: { agent: { remoteSlots: far } }, log: l => logs.push(l) });
  const run = id => { db.upsertTicket(T(id)); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); return `${id}#1`; };
  // Each run that goes on below failed on the other machine, so this machine is the place the rule leaves it.
  const failed = r => db.kvJson(`failedat:${r}`, [{ at: 'other', why: 'its job was refused' }]);
  // A run stopped at its make step (an engine stop): interrupted, its step still marked running.
  const interrupted = id => { const r = run(id); db.setStep(r, 'build/make', 'running'); assert.ok(db.moveRun(r, ['running'], 'interrupted')); failed(r); return r; };
  // A run held at its push step by a short fault whose retry time is due.
  const waiting = id => {
    const r = run(id);
    failed(r);
    db.setStep(r, 'build/make', 'done', { status: 'done' });
    db.setStep(r, 'build/push', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: 'cannot lock ref', until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    return r;
  };
  const local = () => cellView(db, { remote: far, total: all }).local.filter(Boolean).length;
  return { ctl, blocks, pushes, logs, run, interrupted, waiting, local };
}
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

test('a waiting run and an interrupted run do not go on into a full local side, and take the cell in turn once it frees', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  const a = w.run('a1'); // holds the one local cell
  const b = w.interrupted('b1');
  const c = w.waiting('c1');
  for (let i = 0; i < 20; i++) db.now(); // the retry time passes
  await w.ctl.tick();
  assert.equal(db.run(b).state, 'interrupted', 'the interrupted run waits for a local cell');
  assert.equal(db.run(c).state, 'waiting', 'the waiting run waits for a local cell, though the lane has room');
  assert.equal(w.local(), 1, 'GET /api/cells shows no more local runs than the local cells');
  assert.ok(w.logs.some(l => l.startsWith(`${b} waits for a free local cell: 1 of 1`)), w.logs.join('\n'));
  // The cell frees: the interrupted run takes it, and the waiting run still waits.
  assert.ok(db.moveRun(a, ['running'], 'done'));
  await w.ctl.tick();
  assert.equal(db.run(b).state, 'running');
  assert.equal(db.run(c).state, 'waiting');
  assert.equal(w.local(), 1);
  assert.ok(w.logs.some(l => l.startsWith(`${b} resumes from interrupted local: 1 of 1 local cells`)), w.logs.join('\n'));
  // That run ends: the waiting run goes on.
  assert.ok(await until(() => w.blocks.has('b1')));
  w.blocks.get('b1')();
  assert.ok(await until(() => db.run(b).state === 'done'));
  await w.ctl.tick();
  assert.ok(await until(() => w.pushes.includes('c1')), 'the held push runs again');
  await w.ctl.settle();
});

test('a resume goes before a new pick, a run placed there keeps its place, and a side over its count stops nothing', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  // The setting was lowered while two local runs ran: both go on, and nothing more goes on here.
  const a = w.run('a1'), a2 = w.run('a2');
  const c = w.waiting('c1');
  const far = w.waiting('f1');
  db.kv(`${PLACE}${far}`, 'remote'); db.kvDelete(`failedat:${far}`);
  for (let i = 0; i < 20; i++) db.now();
  await w.ctl.tick();
  assert.deepEqual([db.run(a).state, db.run(a2).state], ['running', 'running'], 'no run is stopped');
  assert.equal(db.run(c).state, 'waiting');
  assert.ok(await until(() => w.pushes.includes('f1')), 'a run placed on the other machine goes on there');
  // One run ends: the side is at its count, so still nothing goes on here.
  assert.ok(db.moveRun(a2, ['running'], 'done'));
  db.upsertTicket(T('n1')); // a new ticket, ready
  await w.ctl.tick();
  assert.equal(db.run(c).state, 'waiting');
  assert.equal(db.runsOf('n1').length, 0);
  // The last one ends: the waiting run takes the cell, not the new ticket.
  assert.ok(db.moveRun(a, ['running'], 'done'));
  await w.ctl.tick();
  assert.ok(await until(() => w.pushes.includes('c1')), 'the waiting run went on');
  assert.equal(db.runsOf('n1').length, 0, 'the new ticket waits for the next free cell');
  await w.ctl.settle();
});

test('with the other machine set to 0 slots, waiting runs still wait for a local cell', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, { remote: remoteOf({ cmd: ['runner'], slots: 0, repos: [] }), total: 1 });
  w.run('a1'); // holds the one local cell
  const b = w.interrupted('b1'), c = w.waiting('c1'), d = w.waiting('d1');
  for (let i = 0; i < 30; i++) db.now(); // the retry times pass
  await w.ctl.tick();
  assert.deepEqual([b, c, d].map(r => db.run(r).state), ['interrupted', 'waiting', 'waiting']);
  assert.ok(w.logs.some(l => l.startsWith(`${b} waits for a free local cell: 1 of 1`)), w.logs.join('\n'));
});

test('a run whose turn to open its pull request came goes on with no free local cell, takes none and stops nothing', async () => {
  const db = open(':memory:', { now: clock() });
  const opened = [], blocks = [];
  const runbook = { id: 'build', steps: [make, push, { id: 'pr', kind: 'code', run: 'github.pr.open' }] };
  const code = { make: () => new Promise(() => {}), push: () => ({ ok: true }), 'github.pr.open': ctx => { opened.push(ctx.ticket.id); return new Promise(ok => blocks.push(() => ok('https://example.test/pull/1'))); } };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build: runbook }, code, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const start = id => { db.upsertTicket(T(id)); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook })); return `${id}#1`; };
  const a = start('a1'); // holds the one local cell
  const c = start('c1'), at = db.now() + 5;
  db.setStep(c, 'build/make', 'done', { status: 'done' });
  db.setStep(c, 'build/push', 'done', { ok: true });
  db.setStep(c, 'build/pr', 'waiting', { retryAt: at, tries: 0, faults: 1, kind: 'transient', error: 'New pull requests go out one at a time', until: { kind: 'time', at } });
  assert.ok(db.moveRun(c, ['running'], 'waiting'));
  for (let i = 0; i < 20; i++) db.now(); // its turn comes
  await ctl.tick();
  assert.ok(await until(() => opened.includes('c1')), 'the pull request is opened in its turn');
  assert.equal(db.run(a).state, 'running', 'the run in the cell goes on');
  assert.equal(cellView(db, { remote, total }).local.filter(Boolean).length, 1, 'opening it takes no local cell');
  blocks.forEach(f => f());
  assert.ok(await until(() => db.run(c).state === 'done'));
});
