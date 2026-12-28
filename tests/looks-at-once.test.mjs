// After an engine start every waiting run is due at once, and each look is a job process: the looks go a few at a time
// (src/controller.mjs LOOKS_AT_ONCE), all of them go, and a slow one never holds the others up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController, LOOKS_AT_ONCE, LOOK_LONG_MS } from '../src/controller.mjs';

const settled = () => new Promise(r => setTimeout(r, 20));

function rig(count) {
  let now = 1_000_000;
  const db = open(':memory:', { now: () => now }), going = new Map();
  const build = { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] };
  const waits = { merged: ctx => new Promise(ok => going.set(ctx.ticket.id, () => { going.delete(ctx.ticket.id); ok(true); })) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks: { build }, waits, log: () => {} });
  for (let i = 1; i <= count; i++) {
    const id = `T-${i}`;
    db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 600_000, runbook: build }));
    db.setStep(`${id}#1`, 'build/merged', 'waiting', { until: { kind: 'time', at: now } });
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
  }
  return { db, ctl, going, pass: ms => { now += ms; } };
}

test('many looks that are due at once go a few at a time, and every one goes', async () => {
  const count = LOOKS_AT_ONCE * 2 + 3, w = rig(count);
  w.pass(1000);
  let most = 0;
  for (let i = 0; i < 10 && w.db.runsIn('done').length < count; i++) {
    await w.ctl.tick();
    await settled();
    most = Math.max(most, w.going.size);
    for (const end of [...w.going.values()]) end();
    await settled();
  }
  assert.equal(most, LOOKS_AT_ONCE);
  assert.equal(w.db.runsIn('done').length, count);
});

test('looks that hang stop counting, and the loop wakes for the ones behind them without spinning', async () => {
  const w = rig(LOOKS_AT_ONCE + 2);
  w.pass(1000);
  await w.ctl.tick();
  await settled();
  assert.equal(w.going.size, LOOKS_AT_ONCE);
  const due = w.ctl.nextDue();
  assert.ok(due > 0 && due <= LOOK_LONG_MS, `the next pass comes in ${due} ms`);
  w.pass(LOOK_LONG_MS + 1);
  await w.ctl.tick();
  await settled();
  assert.equal(w.going.size, LOOKS_AT_ONCE + 2, 'the two behind them go');
  for (const end of [...w.going.values()]) end();
  await w.ctl.settle();
});
