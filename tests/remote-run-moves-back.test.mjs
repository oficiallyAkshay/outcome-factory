// A run placed on the other machine that goes back into work finds no free slot there: it is placed again by the one placement rule
// (adapters/agent/cells.mjs placesLeft), so it takes a free Railway cell, and never this machine, as it failed on no place. Work only on
// the other machine keeps it there, and the board says why.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE, LEFT } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { world } from './fixtures/railway-stand-in.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = id => ({ id, source: 'test', job: 'build', repo: 'x' });
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] });

function rig(db, { total = 4, burst = null, handBack = () => true } = {}) {
  const pushes = [], logs = [], backs = [];
  const code = { make: () => ({ ok: true }), push: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; } };
  const agent = { remoteSlots: remote, handBack: async ctx => { backs.push(ctx.run); return handBack(ctx.run); }, ...(burst && { burst, cells: { tick: async () => {} } }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build }, code, adapters: { agent }, log: l => logs.push(l) });
  const full = () => { // the other machine: 2 of 2 in use by new builds
    for (const id of ['f1', 'f2']) {
      db.upsertTicket(T(id));
      assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
      db.kv(`${PLACE}${id}#1`, 'remote');
    }
  };
  const waiting = id => {
    db.upsertTicket(T(id));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    const r = `${id}#1`;
    db.setStep(r, 'build/make', 'done', { status: 'done' });
    db.setStep(r, 'build/push', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: 'checks failed', until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    db.kv(`${PLACE}${r}`, 'remote');
    for (let i = 0; i < 20; i++) db.now();
    return r;
  };
  return { ctl, pushes, logs, backs, full, waiting };
}

test('the other machine is full and this one has a free slot: a run placed there that failed nowhere waits for the other machine', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  w.full();
  const r = w.waiting('a1');
  await w.ctl.tick();
  await w.ctl.tick();
  assert.deepEqual(w.backs, [], 'nothing is brought in: the run does not move');
  assert.equal(db.kv(`${PLACE}${r}`), 'remote', 'it stays placed on the other machine');
  assert.equal(db.run(r).state, 'waiting');
  assert.deepEqual(w.pushes, [], 'it does not go on here');
});

test('with work only on the other machine the run waits there and raises no alarm, though a Railway cell is free', async () => {
  const { db, burst, tick } = world();
  db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'up', url: 'svc-1.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
  const w = rig(db, { total: 2, burst, handBack: () => { throw Object.assign(new Error('work of the run is only on the other machine: a commit its step did not push'), { stays: true }); } });
  w.full();
  const r = w.waiting('b1');
  db.kv(`${LEFT}${r}`, 'a commit its step did not push');
  tick(60_000);
  await w.ctl.tick();
  assert.deepEqual(w.backs, [r]);
  assert.equal(db.run(r).state, 'waiting');
  assert.equal(db.kv(`${PLACE}${r}`), 'remote');
  assert.equal(db.alarms().find(a => a.key === `handback:${r}`), undefined, JSON.stringify(db.alarms()));
  assert.ok(w.logs.some(l => l.startsWith(`${r} stays on the other machine`) && /did not push/.test(l)), w.logs.join('\n'));
  assert.deepEqual(w.pushes, []);
});

test('with both machines full it takes a free Railway cell', async () => {
  const { db, burst, tick } = world();
  db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'up', url: 'svc-1.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
  const w = rig(db, { total: 2, burst });
  w.full(); // 2 of 2 on the other machine, no local slot of the total of 2
  const r = w.waiting('c1');
  tick(60_000); // the clock of this world stands still: let the wait end
  await w.ctl.tick();
  assert.deepEqual(w.backs, [r]);
  assert.equal(db.kv(`${PLACE}${r}`), 'burst:svc-1');
  assert.ok(w.logs.some(l => l.startsWith(`${r} finds no free slot on the other machine`) && l.endsWith('goes burst')), w.logs.join('\n'));
  await w.ctl.settle();
});

test('a lost network on the hand back is a wait the engine retries, never an alarm', async () => {
  const { db, burst, tick } = world();
  db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'up', url: 'svc-1.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
  const w = rig(db, { total: 2, burst, handBack: () => { throw new Error("git exited 128: fatal: unable to access 'https://example.invalid/x.git/': Could not resolve host: example.invalid"); } });
  w.full();
  const r = w.waiting('c1');
  tick(60_000);
  await w.ctl.tick();
  assert.deepEqual(w.backs, [r]);
  assert.equal(db.run(r).state, 'waiting');
  assert.equal(db.kv(`${PLACE}${r}`), 'remote');
  assert.equal(db.alarms().find(a => a.key === `handback:${r}`), undefined, JSON.stringify(db.alarms()));
  assert.ok(w.logs.some(l => l.startsWith(`${r} stays on the other machine`)), w.logs.join('\n'));
});
