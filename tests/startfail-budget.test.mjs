// The start-fail budget charges a run only for its own faults: a load fault (exit 3) is global and free for the run,
// and a wait resets the run's count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

test('a load fault never fails a run, however often it repeats', async () => {
  const db = open(':memory:');
  try {
    db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'x' });
    const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [] } }, code: {} });
    for (let i = 0; i < 8; i++) ctl.settleExit('T-1#1', 0, 3, null);
    assert.equal(db.run('T-1#1').state, 'running');
    assert.equal(db.alarmed('start:T-1#1').count, 0);
    assert.match(db.alarms().find(a => a.key === 'engine:load').text, /could not load/, "the load fault is a real alarm, not a log line"); assert.equal(db.alarms().find(a => a.key === 'engine:load').count, 8);
  } finally { db.close(); }
});

test('a run that reaches waiting starts its fault count again', () => {
  const db = open(':memory:');
  try {
    db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'x' });
    for (let i = 0; i < 3; i++) db.alarm({ key: 'start:T-1#1' });
    db.moveRun('T-1#1', ['running'], 'waiting');
    assert.equal(db.alarmed('start:T-1#1').count, 0);
  } finally { db.close(); }
});
