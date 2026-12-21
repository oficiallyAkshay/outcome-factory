// A run held by a short fault goes on once its retry time passes. The live case of 2026-12-19: a build held at its push step by a
// git fetch fault never retried, because its retry asked the start plan for a slot and the plan gave every free slot to ready
// tickets ranked above it, which could not start while that same held run stopped every start. Nothing ran for 45 minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = (id, outcome) => ({ id, source: 'test', job: 'build', outcome, repo: 'x' });
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };

function held(db, { slots = 1, running = false } = {}) {
  db.upsertTicket(T('a1', 'A')); // ready, its outcome placed above the held build's
  db.upsertTicket(T('b1', 'B'));
  db.placeOutcome('A', { order: 0 }); db.placeOutcome('B', { order: 1 });
  const pushes = [], blocks = new Map();
  const code = {
    make: ctx => new Promise(ok => blocks.set(ctx.ticket.id, () => ok({ ok: true }))),
    push: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; },
  };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots }], slots, runbooks: { build }, code });
  // b1 made its change, then its push met a git fault: the runner leaves it waiting with a retry time.
  db.startRun({ id: 'b1#1', ticket: 'b1', job: 'build', lane: 'x', ttl: 60_000, runbook: build });
  db.setStep('b1#1', 'build/make', 'done', { status: 'done' });
  db.setStep('b1#1', 'build/push', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: 'cannot lock ref refs/remotes/origin/main', until: { kind: 'time', at: db.now() + 5 } });
  assert.ok(db.moveRun('b1#1', ['running'], 'waiting'));
  return { ctl, pushes, blocks };
}
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

test('a run held by a fault retries once its retry time passes, though ready work ranks above it', async () => {
  const db = open(':memory:', { now: clock() });
  const { ctl, pushes } = held(db);
  for (let i = 0; i < 20; i++) db.now(); // the retry time passes
  await ctl.tick();
  assert.ok(await until(() => pushes.includes('b1')), 'the held push runs again');
  await ctl.settle();
  assert.equal(db.run('b1#1').state, 'done');
  await ctl.tick();
  assert.equal(db.runsOf('a1').length, 1, 'with the hold gone, the ready ticket starts');
});

test('a held run whose retry time passes still waits while running work fills every slot', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('c1', 'C')); db.placeOutcome('C', { order: 2 });
  const { ctl, pushes, blocks } = held(db);
  // c1 holds the one slot before b1's fault: a retry never takes a slot from running work.
  db.startRun({ id: 'c1#1', ticket: 'c1', job: 'build', lane: 'x', ttl: 60_000, runbook: build });
  for (let i = 0; i < 20; i++) db.now();
  db.setStep('c1#1', 'build/make', 'running');
  await ctl.tick();
  assert.equal(db.run('b1#1').state, 'waiting', 'the slot is taken');
  assert.deepEqual(pushes, []);
  for (const f of blocks.values()) f();
  await ctl.settle();
});
