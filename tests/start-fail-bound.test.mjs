// A job that dies before any step writes is not resumed forever: it waits longer each time, then the run asks the owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
const START_FAILS = DEFAULT_POLICY.startFails;

test('a job that dies at start asks the owner after a bounded number of tries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-startfail-'));
  const db = open(join(dir, 'engine.db'));
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  // The job opens a path that is a folder, so it dies before it can touch any step.
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { steps: [{ id: 'a', kind: 'code', code: 'noop' }] } },
    code: { noop: () => 1 }, process: { db: dir, engine: join(dir, 'none.mjs') } });
  let starts = 0;
  for (let i = 0; i < START_FAILS + 3; i++) {
    await ctl.tick();
    for (const id of ctl.live()) starts++;
    await ctl.settle?.();
    // jump the clock past the wait
    db.raw.prepare(`UPDATE runs SET claim_until=0 WHERE state='running'`).run();
    if (db.runsIn('waiting').length) break;
  }
  assert.equal(db.runsIn('failed').length, 0, 'only his Drop it fails the run');
  assert.equal(db.runsIn('waiting').length, 1);
  assert.ok(starts <= START_FAILS, `spawned ${starts} times`);
  assert.match(db.openQuestion('T-1')?.body.text ?? '', /died \d+ times before any step/);
});
