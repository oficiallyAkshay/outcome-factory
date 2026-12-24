// The in-process launch settles an ended job with the same handler as a job process: a job that dies before any step wrote is counted, then asks the owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
const START_FAILS = DEFAULT_POLICY.startFails;

test('an in-process job that dies before any step wrote is held after a bounded number of tries and asks no one', async () => {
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
    if (db.runsIn('waiting').length) break;
  }
  assert.equal(db.runsIn('failed').length, 0, 'only his Drop it fails the run');
  assert.equal(db.runsIn('waiting').length, 1);
  assert.ok(starts <= 2 * START_FAILS, `read ${starts} times`); // each start reads the runbook twice: the tick keeps it for the run, the job loads it
  assert.equal(db.openQuestion('T-1'), null, 'a failure of no owner class is never asked');
  const alarms = db.alarms().filter(a => a.key.startsWith('engine:stuck:T-1:'));
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /died \d+ times before any step/);
});
