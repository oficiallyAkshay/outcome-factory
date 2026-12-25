// A run that moves to this machine while it works (adapters/agent/cells.mjs stayHere: the Mac send-back, a step that rewrites its
// branch, a job that cannot go to another machine) goes on only into a free local cell, as a run that resumes does. It waits, gives
// its cell back, and the controller's resume admits one at a time (live, 2026-12-25: three runs moved at once with 1 local slot).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';
import { cells } from '../src/place.mjs';
import { stayHere, movedHere } from '../adapters/agent/cells.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: [] }), total = 3; // 2 remote cells, 1 local cell

function rig(db, started = []) {
  const ends = [];
  const agent = { limitMs: () => 60_000, run: ctx => { started.push(ctx.ticket.id); return new Promise(ok => ends.push(() => ok({ status: 'done', result: 'x' }))); }, finish: async () => {}, remoteSlots: remote };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build }, adapters: { agent }, log: () => {} });
  // A run placed on the other machine that is working now.
  const placed = id => {
    db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    db.kv(`${PLACE}${id}#1`, 'remote');
    return `${id}#1`;
  };
  return { ctl, agent, placed, ends };
}

test('three runs moved to this machine in one pass with 1 local slot: one runs and two wait', async () => {
  const db = open(':memory:', { now: clock() }), started = [];
  const w = rig(db, started);
  try {
  const ids = ['m1', 'm2', 'm3'].map(w.placed);
  for (const r of ids) assert.equal(stayHere(db, r), true);
  assert.equal(cells(db).local.length, 3, 'the move alone counts three runs here: over the one local cell');
  // Each run goes on at its agent step: with the mark it waits, so it gives its cell back, and the agent is not started.
  for (const r of ids) {
    const res = await runJob(db, { run: r, runbook: build, ticket: db.ticket(r.split('#')[0]), adapters: { agent: w.agent } });
    assert.equal(res.state, 'waiting');
    assert.equal(res.movedHere, true);
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
  }
  assert.deepEqual(started, []);
  assert.equal(cells(db).local.length, 0, 'the waiting runs hold no cell');
  await w.ctl.tick();
  const states = ids.map(r => db.run(r).state);
  assert.equal(states.filter(s => s === 'running').length, 1, states.join());
  assert.equal(states.filter(s => s === 'waiting').length, 2, states.join());
  assert.equal(cells(db).local.length, 1);
  const [goes] = ids.filter(r => db.run(r).state === 'running');
  assert.equal(movedHere(db, goes), false, 'the admitted run lost its mark');
  for (const r of ids.filter(x => x !== goes)) assert.equal(movedHere(db, r), true, 'the others still wait for a cell');
  } finally { w.ends.forEach(end => end()); await w.ctl.settle(); await w.ctl.shutdown({ grace: 100 }); } // end the admitted run's agent, so no timer stays open
});

test('a run that was never placed away takes no mark and does not wait', () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket({ id: 'n1', source: 'test', job: 'build', repo: 'x' });
  assert.equal(stayHere(db, 'n1#1'), false);
  assert.equal(movedHere(db, 'n1#1'), false);
});

test('each kind of move waits: a job that cannot go to the other machine throws a try-free wait, the Mac send-back marks the run', async () => {
  const { waitForCell } = await import('../adapters/agent/cli.mjs');
  const { END_CHECKS, walkEndChecks } = await import('../src/end-checks.mjs');
  const db = open(':memory:', { now: clock() });
  const w = rig(db);
  // A job that cannot go to the other machine (a pack that cannot be given there, kept notes, a branch that cannot be pushed).
  const a = w.placed('k1');
  stayHere(db, a);
  assert.throws(() => waitForCell(db, a, 'a kept file is not text'), e => e.kind === 'transient' && e.movedHere === true && e.retryAt <= db.now());
  db.kvDelete(`cell:moved:${a}`);
  assert.doesNotThrow(() => waitForCell(db, a, 'x'), 'a run with no mark goes on');
  // The Mac send-back from a Linux cell: sending the instruction moves the run here, with the mark.
  const b = w.placed('k2');
  db.kv(`${PLACE}${b}`, 'burst:c1');
  const sent = [];
  const c = { db, run: b, at: 'a', ticket: db.ticket('k2'), seen: { lacks: ['images'], gave: false, ask: { files: ['App.swift'] } }, refuse: key => { sent.push(key); return true; } };
  const res = await walkEndChecks(c, END_CHECKS.filter(f => f.name === 'seenMac'));
  assert.equal(res.again, true);
  assert.deepEqual(sent, ['seen-mac:a']);
  assert.equal(movedHere(db, b), true, 'the Mac send-back marks the run: it waits for a local cell');
});
