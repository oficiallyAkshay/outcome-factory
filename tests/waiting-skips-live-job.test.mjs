// A waiting run whose old job is still ending is not launched again: the old job's exit would delete the new handle and settle the new job's run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

test('the waiting loop starts no second job while the first job of the run is still live', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  let calls = 0; let release;
  const gate = new Promise(ok => { release = ok; });
  const code = { hold: async () => { calls++; await gate; return {}; } };
  const runbooks = { build: { id: 'rb', steps: [{ id: 'hold', kind: 'code', run: 'hold' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks, code });
  try {
    await ctl.tick();
    for (let i = 0; i < 50 && !calls; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(calls, 1);
    const run = db.runs(`state='running'`)[0];
    // the job wrote 'waiting' with no step left to wait on; its exit event has not arrived yet
    db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run(run.id);
    await ctl.tick();
    await new Promise(r => setTimeout(r, 50));
    assert.equal(db.run(run.id).state, 'waiting', 'the tick did not take a run whose job is still live');
    assert.equal(calls, 1, 'no second job started');
  } finally { release(); await ctl.settle?.(); }
});
