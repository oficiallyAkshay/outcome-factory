// A step placed on the other machine or a Railway cell that finds it must run here gives up its place and asks for a local slot like
// any run: with none free it waits in this machine's line and starts no process; with one free it starts, and the wait adds no fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { stayLocal } from '../adapters/agent/cells.mjs';
import { remoteOf, PLACE, STAYWHY } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };

function rig() {
  const db = open(':memory:', { now: clock() });
  const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] }), total = 2; // 1 remote cell, 1 local slot
  const started = [], blocks = new Map(), logs = [];
  const code = { make: ctx => { started.push(ctx.ticket.id); return new Promise(ok => blocks.set(ctx.ticket.id, () => ok({ ok: true }))); } };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['priv'], slots: total }], slots: total, runbooks: { build }, code, adapters: { agent: { remoteSlots: remote } }, log: l => logs.push(l) });
  const run = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'priv' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); return `${id}#1`; };
  return { db, ctl, started, blocks, logs, run };
}

test('a run that gave up its place waits while the one local slot is in use, starts no process, and starts when the slot is free', async () => {
  for (const place of ['remote', 'burst:svc-1']) {
    const w = rig();
    w.run('busy'); // a run that holds the one local slot
    // A second run, placed away, finds its step must run here: it gives up the place and its step waits with no fault.
    const r = w.run('moved');
    w.db.kv(`${PLACE}${r}`, place);
    w.db.setStep(r, 'build/make', 'running');
    const e = stayLocal(w.db, r, 'its saved notes are too large for the other machine');
    assert.match(e.message, /waits for a free local slot/);
    assert.notEqual(w.db.kv(`${STAYWHY}${r}`), null, 'the place away is free at once');
    assert.equal(e.lacks, true); assert.ok(e.retryAt <= w.db.now(), 'retried at once');
    w.db.setStep(r, 'build/make', 'waiting', { retryAt: w.db.now() + 1, tries: 0, faults: 0, kind: 'transient', error: e.message, until: { kind: 'time', at: w.db.now() + 1 } });
    assert.ok(w.db.moveRun(r, ['running'], 'waiting'));
    for (let i = 0; i < 20; i++) w.db.now();
    await w.ctl.tick();
    assert.equal(w.db.run(r).state, 'waiting', `it waits in the local line: ${w.logs.join('\n')}`);
    assert.deepEqual(w.started, [], 'no second job starts here');
    assert.match(w.db.runSteps(r).find(s => s.id === 'build/make')?.output?.error ?? '', /free local slot/);
    // The slot frees: it starts here.
    assert.ok(w.db.moveRun('busy#1', ['running'], 'done'), 'the slot frees');
    for (let i = 0; i < 20; i++) w.db.now();
    await w.ctl.tick();
    assert.ok(w.started.includes('moved'), `it starts when the slot is free: ${w.logs.join('\n')}`);
    w.blocks.get('moved')?.(); await w.ctl.settle();
  }
});

test('a run that holds no place away is local as it is: stayLocal asks it for nothing', () => {
  const w = rig(), r = w.run('plain');
  assert.equal(stayLocal(w.db, r, 'any reason'), null);
  w.db.kv(`${STAYWHY}${r}`, 'it stays on this machine');
  assert.equal(stayLocal(w.db, r, 'any reason'), null);
});
