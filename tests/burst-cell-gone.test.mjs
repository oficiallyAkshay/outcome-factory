// A run that waits keeps its place `burst:<cell>` but holds no cell meanwhile: the cell can stop while idle or be taken by another
// run. A waiting run and an interrupted run whose cell is gone or taken are placed again (src/controller.mjs placedAgain), and one
// whose cell is still its own keeps it; with no free place it waits. GET /api/stats counts Railway as its own slots (slots.burst).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { cellView, takeCell } from '../src/place.mjs';
import { cellGone } from '../adapters/agent/cells.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { CELL, LIMIT } from '../src/burst.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };
const up = (db, id, run = null) => db.kv(`${CELL}${id}`, JSON.stringify({ id, state: 'up', url: `${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: run ? null : db.now(), run }));

function rig(db, remote, total) {
  const blocks = new Map(), logs = [];
  const code = { make: ctx => new Promise(ok => blocks.set(ctx.ticket.id, () => ok({ ok: true }))), push: () => ({ ok: true }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['priv'], slots: total }], slots: total, runbooks: { build }, code, adapters: { agent: { remoteSlots: remote } }, log: l => logs.push(l) });
  const run = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'priv' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); return `${id}#1`; };
  // A run that waits at its make step for its retry time, placed on a cell.
  const waiting = (id, at) => {
    const r = run(id);
    db.setStep(r, 'build/make', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: 'a short fault', until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    db.kv(`${PLACE}${r}`, at);
    return r;
  };
  const interrupted = (id, at) => { const r = run(id); db.setStep(r, 'build/make', 'running'); assert.ok(db.moveRun(r, ['running'], 'interrupted')); db.kv(`${PLACE}${r}`, at); return r; };
  return { ctl, blocks, logs, run, waiting, interrupted };
}

test('a waiting run and an interrupted run whose Railway cell is gone or taken are placed again; one whose cell is its own keeps it', async () => {
  const db = open(':memory:', { now: clock() });
  const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] }), total = 4; // 1 remote cell, 3 local cells
  const w = rig(db, remote, total);
  // Another run took svc-1 while its first run waited; svc-2 is still idle and its run's own; svc-3 is nobody's; the cell `gone` was removed.
  up(db, 'svc-1'); up(db, 'svc-2'); up(db, 'svc-3');
  const other = w.run('o1');
  assert.ok(takeCell(db, other));
  assert.equal(db.kv(`${PLACE}${other}`), 'burst:svc-1');
  const taken = w.waiting('w1', 'burst:svc-1');
  const own = w.waiting('w2', 'burst:svc-2');
  const gone = w.interrupted('i1', 'burst:gone');
  assert.deepEqual([cellGone(db, taken), cellGone(db, own), cellGone(db, gone), cellGone(db, other)], [true, false, true, false]);
  for (let i = 0; i < 20; i++) db.now();
  await w.ctl.tick();
  for (const r of [taken, own, gone]) assert.equal(db.run(r).state, 'running', `${r} goes on`);
  assert.equal(db.kv(`${PLACE}${own}`), 'burst:svc-2', `a run whose cell is its own keeps it: ${w.logs.join("\n")}`);
  // Placed again by the rule: the free cell that no run waits on first, then the free remote slot.
  assert.deepEqual([db.kv(`${PLACE}${gone}`), db.kv(`${PLACE}${taken}`)].sort(), ['burst:svc-3', 'remote'], w.logs.join('\n'));
  const third = db.kv(`${PLACE}${gone}`) === 'burst:svc-3' ? gone : taken;
  // Each cell shows at most one run, and no run sits on a cell that is not there.
  const v = cellView(db, { remote, total, burst: { maxCells: 4, cells: 4 } });
  assert.deepEqual(v.burstCells.map(({ cell, run }) => [cell, run?.run ?? null]), [['svc-1', other], ['svc-2', own], ['svc-3', third]]);
  assert.equal(v.remote.filter(Boolean).length, 1, 'the other one placed again is in the remote row');
  assert.ok(w.logs.some(l => l.startsWith(`${taken} leaves burst:svc-1`)), w.logs.join('\n'));
  assert.ok(w.logs.some(l => l.startsWith(`${gone} leaves burst:gone`)), w.logs.join('\n'));
  for (const id of ['o1', 'w1', 'w2', 'i1']) if (w.blocks.has(id)) w.blocks.get(id)();
  await w.ctl.settle();
});

test('a run whose Railway cell is gone waits, keeping its place, while no other place is free, then takes the next cell', async () => {
  const db = open(':memory:', { now: clock() });
  const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] }), total = 3; // 1 remote cell, 2 local cells
  const w = rig(db, remote, total);
  db.kv(`${LIMIT}remote`, 0); // the owner set the other machine to no cells
  w.run('l1'); w.run('l2');
  const a = w.waiting('w1', 'burst:gone');
  for (let i = 0; i < 20; i++) db.now();
  await w.ctl.tick();
  assert.equal(db.run(a).state, 'waiting', w.logs.join('\n'));
  assert.equal(db.kv(`${PLACE}${a}`), 'burst:gone', 'it is placed again on a later tick, so its place stays');
  // A cell comes up: the run takes it.
  up(db, 'svc-9');
  for (let i = 0; i < 20; i++) db.now();
  await w.ctl.tick();
  assert.equal(db.run(a).state, 'running', w.logs.join('\n'));
  assert.equal(db.kv(`${PLACE}${a}`), 'burst:svc-9');
  for (const id of ['l1', 'l2', 'w1']) if (w.blocks.has(id)) w.blocks.get(id)();
  await w.ctl.settle();
});

test('GET /api/stats counts this Mac and the other machine as GET /api/cells shows them, and Railway as its own slots', async () => {
  const db = open(':memory:');
  const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['priv'] }), burst = { cells: 3, maxCells: 4 };
  const start = (id, where, job = 'build') => {
    db.upsertTicket({ id, source: 'test', job, repo: 'priv' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job, lane: 'main', owner: 'me' }));
    if (where === 'remote') db.kv(`${PLACE}${id}#1`, 'remote');
    if (where === 'burst') assert.ok(takeCell(db, `${id}#1`));
  };
  for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) up(db, id);
  start('L1', 'local'); start('R1', 'remote'); start('R2', 'remote');
  for (const id of ['B1', 'B2', 'B3', 'B4', 'B5']) start(id, 'burst');
  start('S1', 'local', 'filing'); // a side job holds no cell
  const api = createApi(db, { lanes: [{ id: 'main', catchAll: true, slots: 4 }], slots: 4, agent: { remoteSlots: remote, burst } });
  const srv = api.listen(0, '127.0.0.1');
  await new Promise(ok => srv.once('listening', ok));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const s = await (await fetch(`${base}/api/stats`)).json();
    const c = await (await fetch(`${base}/api/cells`)).json();
    const busy = row => row.filter(Boolean).length;
    assert.equal(s.slots.used, busy(c.local) + busy(c.remote), 'this Mac and the other machine: their busy cells');
    assert.deepEqual([s.slots.used, s.slots.total], [3, 4]);
    assert.equal(s.slots.burst.used, c.burstCells.filter(x => x.run).length);
    // No burst is open: Railway's total is the cells that exist, never fewer than the runs on them.
    assert.deepEqual(s.slots.burst, { used: 5, total: 5 });
  } finally { srv.close(); }
});
