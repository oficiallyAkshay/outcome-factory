// The start plan reads the parts that are the same for every waiting run (tickets, holds, urgent set, order, slots in use) once for each
// change of the board: a pass with ten waiting runs and its nextDue build at most 3 shared bases (live, 2026-12-24: ten waiting runs
// held one core for 8 minutes, every ask building a whole new plan over every ticket).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { planBuilds, fits } from '../src/router.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };

test('a pass with ten waiting runs on a board of 4,000 tickets, and its nextDue, build at most 3 plans', async () => {
  const db = open(':memory:', { now: clock() });
  const dir = mkdtempSync(join(tmpdir(), 'of-plan-'));
  writeFileSync(join(dir, 'job'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 2 }], slots: 2, runbooks: { build }, code: {}, adapters: {}, process: { db: join(dir, 'none.db'), engine: join(dir, 'none.mjs'), node: join(dir, 'job') }, log: () => {} });
  for (let i = 0; i < 4000; i++) { db.upsertTicket({ id: `t-${i}`, source: 'test', job: 'build', repo: 'x' }); }
  const start = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); return `${id}#1`; };
  start('busy-1'); start('busy-2'); // both slots are in use
  const waiting = Array.from({ length: 10 }, (_, i) => {
    const r = start(`w-${i}`);
    db.setStep(r, 'build/make', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: 'cannot lock ref', until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    return r;
  });
  for (let i = 0; i < 20; i++) db.now(); // the retry times pass
  const before = planBuilds.n;
  await ctl.tick();
  ctl.nextDue();
  const builds = planBuilds.n - before;
  assert.deepEqual(waiting.map(id => db.run(id).state), Array(10).fill('waiting'), 'no waiting run goes on: no slot is free');
  assert.ok(builds <= 3, `${builds} plans built`);
  await ctl.shutdown({ grace: 0 });
  rmSync(dir, { recursive: true, force: true });
});

const agentBuild = { id: 'build', steps: [{ id: 'make', kind: 'agent', run: 'make' }] };

test('nextDue builds no plan for a waiting run whose wait is not over, and still lists its time', async () => {
  const db = open(':memory:', { now: clock() });
  const dir = mkdtempSync(join(tmpdir(), 'of-plan-'));
  writeFileSync(join(dir, 'job'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 2 }], slots: 2, runbooks: { build: agentBuild }, code: {}, adapters: {}, process: { db: join(dir, 'none.db'), engine: join(dir, 'none.mjs'), node: join(dir, 'job') }, log: () => {} });
  const start = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: agentBuild })); return `${id}#1`; };
  start('busy-1'); start('busy-2');
  for (let i = 0; i < 6; i++) {
    const r = start(`w-${i}`), at = db.now() + 5_000_000 + i;
    db.setStep(r, 'build/make', 'waiting', { retryAt: at, tries: 0, faults: 1, kind: 'transient', error: 'cannot lock ref', until: { kind: 'time', at } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
  }
  await ctl.tick();
  const before = planBuilds.n;
  const due = ctl.nextDue();
  assert.equal(planBuilds.n - before, 0, 'nextDue plans nothing for a run that has not reached its time');
  assert.ok(due != null && due > 0, 'the earliest wait still arms a timer');
  assert.ok(due < 5_100_000, 'and it is the time of a waiting run that has no free slot');
  await ctl.shutdown({ grace: 0 });
  rmSync(dir, { recursive: true, force: true });
});

test('an ask for one waiting run goes over the tickets that can start, not every open ticket of a board of 4,000', async () => {
  const db = open(':memory:', { now: clock() });
  const L = { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], pools: [], total: 1 };
  // 4,000 tickets that nothing lets start: each waits on a ticket that never ends.
  db.upsertTicket({ id: 'gate', source: 'test', job: 'build', repo: 'x', blockers: ['gate-2'] });
  db.upsertTicket({ id: 'gate-2', source: 'test', job: 'build', repo: 'x', blockers: ['gate'] });
  for (let i = 0; i < 4000; i++) db.upsertTicket({ id: `t-${i}`, source: 'test', job: 'build', repo: 'x', blockers: ['gate'] });
  const start = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); return `${id}#1`; };
  start('busy-1');
  const ids = Array.from({ length: 40 }, (_, i) => { const r = start(`w-${i}`); assert.ok(db.moveRun(r, ['running'], 'waiting')); return `w-${i}`; });
  fits(db, L, ids[0]); // the first ask builds what the others share
  const before = planBuilds.scanned;
  for (const id of ids) fits(db, L, id);
  const scanned = planBuilds.scanned - before;
  assert.ok(scanned <= ids.length * 50, `${scanned} tickets went over in 40 asks`);
});

test('an ask for a run in a full lane puts no ready ticket in order, and one with a free slot still picks it', () => {
  const db = open(':memory:', { now: clock() });
  const L = { key: 'repo', lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 2 }], pools: [], total: 2 };
  for (let i = 0; i < 500; i++) db.upsertTicket({ id: `t-${i}`, source: 'test', job: 'build', repo: 'x', outcome: 'o1' });
  const start = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x', outcome: 'o1' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); return `${id}#1`; };
  start('busy-1'); start('busy-2');
  const r = start('w-0'); assert.ok(db.moveRun(r, ['running'], 'waiting'));
  const before = planBuilds.ordered;
  assert.equal(fits(db, L, 'w-0'), false, 'both slots are in use');
  assert.equal(planBuilds.ordered - before, 0, 'the 500 ready tickets were not put in order');
  const L2 = { ...L, lanes: [{ ...L.lanes[0], slots: 3 }], total: 3 };
  assert.equal(fits(db, L2, 'w-0'), true, 'a free slot still goes to the waiting run');
});

test('a running job renewing its claim, noting its work or rewriting its running step leaves the shared plan as it was', () => {
  const db = open(':memory:', { now: clock() });
  const L = { key: 'repo', lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 2 }], pools: [], total: 2 };
  for (let i = 0; i < 200; i++) db.upsertTicket({ id: `t-${i}`, source: 'test', job: 'build', repo: 'x' });
  const start = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); return `${id}#1`; };
  const busy = start('busy-1'); start('busy-2');
  const r = start('w-0'); assert.ok(db.moveRun(r, ['running'], 'waiting'));
  db.setStep(busy, 'build/make', 'running', { n: 0 });
  fits(db, L, 'w-0');
  const before = planBuilds.n;
  const epoch = db.run(busy).epoch;
  for (let k = 1; k <= 5; k++) {
    assert.ok(db.renewClaim(busy, epoch, 60_000 + k));
    db.noteAct(busy, `step ${k}`);
    db.noteRun(busy, { cost: k, tokens: k });
    db.setStep(busy, 'build/make', 'running', { n: k });
    assert.equal(fits(db, L, 'w-0'), false, 'both slots are in use');
  }
  assert.equal(planBuilds.n - before, 0, 'no plan was built again');
  // A write the plan does read still builds it again: a run that ends frees its slot.
  assert.ok(db.moveRun(busy, ['running'], 'done'));
  assert.equal(fits(db, L, 'w-0'), true, 'the freed slot goes to the waiting run');
  assert.ok(planBuilds.n - before >= 1, 'a run that ended built the plan again');
});
