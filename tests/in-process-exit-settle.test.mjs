// The in-process launch settles an ended job with the same handler as a job process: a job that dies before any step wrote is counted, then fails its run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
const START_FAILS = DEFAULT_POLICY.startFails;

test('an in-process job that dies before any step wrote fails its run after a bounded number of tries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-inproc-'));
  const db = open(join(dir, 'engine.db'));
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  let starts = 0;
  const runbooks = { get build() { starts++; throw new Error('cannot load'); } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks, code: {} });
  for (let i = 0; i < START_FAILS + 3; i++) {
    await ctl.tick();
    await ctl.settle?.();
    db.raw.prepare(`UPDATE runs SET claim_until=0 WHERE state='running'`).run();
    if (db.runsIn('failed').length) break;
  }
  assert.equal(db.runsIn('failed').length, 1);
  assert.ok(starts <= 2 * START_FAILS, `read ${starts} times`); // each start reads the runbook twice: the tick keeps it for the run, the job loads it
  assert.ok(db.entries('T-1', 'finding').some(e => /died \d+ times before any step/.test(e.body.error)));
});
