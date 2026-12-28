// Runs that wait for a slot of this machine go in order: a run whose change is built first, then the run that waited longest for a slot,
// counted from the first time it found none (kept with the run, so a restart keeps it). Live, 2026-12-23: a new build took the slot
// that two finished changes had waited for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const T = (id, more = {}) => ({ id, source: 'test', job: 'build', repo: 'x', outcome: 'o1', ...more });
const push = { id: 'push', kind: 'code', run: 'push' };
const plain = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }, push] };
const agentic = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, push] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }), total = 3; // 2 remote cells, 1 local cell
// A run that failed on the other machine (no Railway cell is up): the rule leaves it this machine alone.
const failedOther = (db, run) => db.kvJson(`failedat:${run}`, [{ at: 'other', why: 'its step needs the Mac screen' }]);
const age = db => { for (let i = 0; i < 20; i++) db.now(); };

// The push step holds its slot for good and notes which run took it: `order` is the runs in the order they went on.
const order = [];
function rig(db, guard) {
  const code = { make: () => ({ ok: true }), push: ctx => { order.push(ctx.run); return new Promise(() => {}); } };
  return createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build: plain }, code, guard, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
}
// A run that waits for a slot; `built` gives it a runbook whose agent step is done, `ends` the time its wait is over.
function waiting(db, id, { built = false, ends = 5, n = 1, ...more } = {}) {
  const rb = built ? agentic : plain;
  const run = `${id}#${n}`;
  db.upsertTicket(T(id, more));
  assert.ok(db.startRun({ id: run, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: rb }));
  db.setStep(run, 'build/make', 'done', { status: 'done' });
  db.setStep(run, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + ends } });
  assert.ok(db.moveRun(run, ['running'], 'waiting'));
  failedOther(db, run);
  return run;
}
function holder(db, id) {
  db.upsertTicket(T(id));
  assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: plain }));
  return `${id}#1`;
}

test('of three waiting runs, the one with a built change goes first, then the one that waited longest', async () => {
  const db = open(':memory:', { now: (() => { let t = 1000; return () => ++t; })() });
  const ctl = rig(db);
  const held = holder(db, 'h1');
  const a = waiting(db, 'a1'), b = waiting(db, 'b1'), c = waiting(db, 'c1', { built: true });
  db.kv(`slotwait:${a}`, 100); db.kv(`slotwait:${b}`, 200); db.kv(`slotwait:${c}`, 300);
  assert.ok(db.moveRun(held, ['running'], 'cancelled'));
  order.length = 0;
  age(db);
  await ctl.tick();
  assert.deepEqual(order, [c], 'the built change took the one local slot, though it waited least');
  assert.ok(db.moveRun(c, ['running'], 'cancelled'));
  await ctl.tick();
  assert.deepEqual(order, [c, a], 'then the run that waited longest');
});

test('a new run of a withdrawn ticket goes after runs that already waited', async () => {
  const db = open(':memory:', { now: (() => { let t = 1000; return () => ++t; })() });
  const ctl = rig(db);
  const held = holder(db, 'h1');
  db.upsertTicket(T('w1'));
  assert.ok(db.startRun({ id: 'w1#1', ticket: 'w1', job: 'build', lane: 'x', ttl: 60_000, runbook: plain }));
  assert.ok(db.moveRun('w1#1', ['running'], 'cancelled')); // withdrawn: its wait ends with the run
  const fresh = waiting(db, 'w1', { n: 2 }); // the new run of the withdrawn ticket: it has not found a slot lacking yet
  const old = waiting(db, 'a1'); // a run that began to wait before it, by the clock of its wait
  db.kv(`slotwait:${old}`, 100);
  assert.equal(db.kv(`slotwait:${fresh}`), null, 'the new run starts its own wait');
  assert.ok(db.moveRun(held, ['running'], 'cancelled'));
  order.length = 0;
  age(db);
  await ctl.tick();
  assert.deepEqual(order, [old]);
});

test('the order is the same after an engine restart', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'slot-order-')), 'e.db');
  let t = 1000;
  const now = () => ++t;
  let db = open(file, { now });
  let ctl = rig(db);
  const held = holder(db, 'h1');
  const early = waiting(db, 'b1', { ends: 100_000 }); // started first, its wait is not over yet
  const late = waiting(db, 'a1'); // started second, its wait is over: it finds no slot first
  age(db);
  await ctl.tick();
  assert.notEqual(db.kv(`slotwait:${late}`), null, 'the run that found no slot has its wait kept');
  assert.equal(db.kv(`slotwait:${early}`), null);
  db.setStep(early, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 1 } });
  db.close?.();
  db = open(file, { now });
  ctl = rig(db);
  assert.ok(db.moveRun(held, ['running'], 'cancelled'));
  order.length = 0;
  age(db);
  await ctl.tick();
  assert.deepEqual(order, [late], 'the run that began to wait first still goes first');
});

test('the card of a run that waits names its place among the runs for this machine and how long it waited', async () => {
  const db = open(':memory:', { now: (() => { let t = 1000; return () => ++t; })() });
  const ctl = rig(db);
  holder(db, 'h1');
  const a = waiting(db, 'a1'), b = waiting(db, 'b1');
  age(db);
  await ctl.tick(); // both find no slot: the wait of each starts
  assert.notEqual(db.kv(`slotwait:${a}`), null);
  const card = id => explainer(db, layoutOf([{ id: 'x', key: 'repo', values: ['x'], slots: total }], total, []))(db.ticket(id));
  assert.match(card('a1'), /1st of 2 runs waiting for this machine, waited \d+ minutes?/);
  assert.match(card('b1'), /2nd of 2 runs waiting for this machine/);
});
