// A waiting run whose retry time has passed asks the plan for a place like a new start does. With the machine total full, a new start may
// still take a free Railway cell (the plan's `extra`); the resume asked without it, so a free cell stayed empty (live, 2026-12-23: nine of
// eleven cells empty while three runs waited). A run let through only by `extra` goes to a Railway cell or keeps waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createController } from '../src/controller.mjs';
import { takeCell } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { markHere } from '../adapters/agent/here.mjs';
import { CELL } from '../src/burst.mjs';
import { world } from './fixtures/railway-stand-in.mjs';

const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] }), total = 2; // one remote slot, one local slot
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };

function rig(cap = 9) {
  const { db, burst, tick } = world();
  const pushes = [];
  const code = { make: () => new Promise(() => {}), push: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; } };
  const cellsFake = { tick: async () => {} };
  const adapters = { agent: { remoteSlots: remote, burst, cells: cellsFake } };
  const ctl = createController(db, { lanes: [{ id: 'side', slots: cap }, { id: 'rest', catchAll: true, slots: 0 }], slots: total, runbooks: { build }, code, adapters, log: () => {} });
  const hold = (id, where) => {
    if (!db.ticket('H')) db.upsertTicket({ id: 'H', source: 'local', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
    db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'priv' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', ttl: 600_000, runbook: build }));
    if (where === 'remote') db.kv(`${PLACE}${id}#1`, 'remote');
    return `${id}#1`;
  };
  const waiting = id => {
    const r = hold(id);
    db.setStep(r, 'build/make', 'done', { status: 'done' });
    db.setStep(r, 'build/push', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: 'cannot lock ref', until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    return r;
  };
  const cell = () => db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'up', url: 'svc-1.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
  return { db, ctl, pushes, hold, waiting, cell, tick };
}

test('the machine total is full and a Railway cell is free: a waiting run whose retry time has passed takes the cell', async () => {
  const w = rig();
  w.hold('a1'); w.hold('b1', 'remote'); // both slots of the total are taken
  const r = w.waiting('c1');
  w.cell();
  w.tick(60_000); // the retry time passes
  await w.ctl.tick();
  assert.equal(w.db.run(r).state, 'running');
  assert.equal(w.db.kv(`${PLACE}${r}`), 'burst:svc-1');
  await w.ctl.settle();
});

test('a run kept off Railway keeps waiting and takes no slot over the total, though a cell is free', async () => {
  const w = rig();
  w.hold('a1'); w.hold('b1', 'remote');
  const r = w.waiting('c1');
  markHere(w.db, 'c1', 'the step needs a Mac screen', 'mac'); // a real Mac need: only its step lifts it (adapters/agent/here.mjs)
  w.cell();
  w.tick(60_000);
  await w.ctl.tick();
  assert.equal(w.db.run(r).state, 'waiting');
  assert.equal(w.db.kv(`${PLACE}${r}`), null);
  assert.equal(w.db.runsIn('running').length, 2);
});

test('with no cell free the run waits, and a stream at its cap starts nothing more', async () => {
  const w = rig(1); // the stream holds 1 slot and it is taken, while the machine total has room
  w.hold('a1');
  const r = w.waiting('c1');
  w.cell();
  w.tick(60_000);
  await w.ctl.tick();
  assert.equal(w.db.run(r).state, 'waiting', 'the stream is at its cap');
  assert.equal(w.db.runsIn('running').length, 1);
});
