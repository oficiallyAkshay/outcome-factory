// A job process that cannot be spawned (EAGAIN, ENOMEM, EMFILE) is counted as a start failure and is held with no question; it does not crash the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
const START_FAILS = DEFAULT_POLICY.startFails;

test('a spawn error counts as a start failure and is held with an alarm and no question', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-spawnerr-'));
  const db = open(join(dir, 'engine.db'));
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { steps: [{ id: 'a', kind: 'code', code: 'noop' }] } },
    code: { noop: () => 1 }, process: { db: dir, engine: join(dir, 'none.mjs'), node: join(dir, 'no-such-node') }, log: () => {} });
  for (let i = 0; i < START_FAILS + 3; i++) {
    await ctl.tick();
    await ctl.settle?.();
    db.raw.prepare(`UPDATE runs SET claim_until=0 WHERE state='running'`).run();
    if (db.runsIn('waiting').length) break;
  }
  assert.equal(db.runsIn('failed').length, 0, 'a held run is not failed');
  assert.equal(db.runsIn('waiting').length, 1);
  assert.equal(db.openQuestion('T-1'), null, 'no question');
  assert.match(db.alarms().find(a => a.key.startsWith('engine:stuck:T-1:'))?.text ?? '', /died \d+ times before any step/);
});
