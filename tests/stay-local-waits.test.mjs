// A step placed on the other machine that fails there moves to the next place. With no Railway cell in the settings that is this
// machine: with no local slot free it waits in this machine's line and starts no process; with one free it starts, and the move adds no fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { moveOn, leavePlace, failedAt } from '../adapters/agent/cells.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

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
  return { db, ctl, started, blocks, logs, run, remote };
}

test('a run that failed on the other machine waits while the one local slot is in use, starts no process, and starts when the slot is free', async () => {
  {
    const w = rig(), place = 'remote';
    w.run('busy'); // a run that holds the one local slot
    // A second run, placed away, fails there: it moves on to this machine and its step waits with no fault.
    const r = w.run('moved');
    w.db.kv(`${PLACE}${r}`, place);
    w.db.setStep(r, 'build/make', 'running');
    const e = moveOn(w.db, r, 'its saved notes are too large for the other machine', w.remote);
    assert.match(e.message, /so the run goes to this machine/);
    assert.equal(w.db.kv(`${PLACE}${r}`), null, 'the place away is free at once');
    assert.deepEqual(failedAt(w.db, r).map(f => f.at), ['other']);
    assert.equal(e.lacks, true); assert.ok(e.retryAt <= w.db.now(), 'retried at once');
    w.db.setStep(r, 'build/make', 'waiting', { retryAt: w.db.now() + 1, tries: 0, faults: 0, kind: 'transient', error: e.message, until: { kind: 'time', at: w.db.now() + 1 } });
    assert.ok(w.db.moveRun(r, ['running'], 'waiting'));
    for (let i = 0; i < 20; i++) w.db.now();
    await w.ctl.tick();
    assert.equal(w.db.run(r).state, 'waiting', `it waits in the local line: ${w.logs.join('\n')}`);
    assert.deepEqual(w.started, [], 'no second job starts here');
    assert.match(w.db.runSteps(r).find(s => s.id === 'build/make')?.output?.error ?? '', /goes to this machine/);
    // The slot frees: it starts here.
    assert.ok(w.db.moveRun('busy#1', ['running'], 'done'), 'the slot frees');
    for (let i = 0; i < 20; i++) w.db.now();
    await w.ctl.tick();
    assert.ok(w.started.includes('moved'), `it starts when the slot is free: ${w.logs.join('\n')}`);
    w.blocks.get('moved')?.(); await w.ctl.settle();
  }
});

test('a run that holds no place away has no place to leave: leavePlace marks nothing', () => {
  const w = rig(), r = w.run('plain');
  assert.equal(leavePlace(w.db, r, 'any reason'), false);
  assert.deepEqual(failedAt(w.db, r), []);
});
