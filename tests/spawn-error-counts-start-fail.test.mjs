// A job process that cannot be spawned (EAGAIN, ENOMEM, EMFILE) is counted as a start failure and asks the owner; it does not crash the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
const START_FAILS = DEFAULT_POLICY.startFails;

test('a spawn error counts as a start failure and ends in a question to the owner', async () => {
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
  assert.equal(db.runsIn('failed').length, 0, 'only his Drop it fails the run');
  assert.equal(db.runsIn('waiting').length, 1);
  assert.match(db.openQuestion('T-1')?.body.text ?? '', /keeps failing: what next\?$/);
  assert.match((db.openQuestion('T-1')?.body.evidence ?? []).join('\n'), /died \d+ times before any step/);
});
