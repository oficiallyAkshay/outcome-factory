// A job that dies before any step writes is not resumed forever: it waits longer each time, then the run is held and asks nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
const START_FAILS = DEFAULT_POLICY.startFails;

test('a job that dies at start is held after a bounded number of tries, with an alarm and no question', async () => {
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
  assert.equal(db.runsIn('failed').length, 0, 'a held run is not failed');
  assert.equal(db.runsIn('waiting').length, 1);
  assert.ok(starts <= START_FAILS, `spawned ${starts} times`);
  assert.equal(db.openQuestion('T-1'), null, 'no question');
  assert.match(db.alarms().find(a => a.key.startsWith('engine:stuck:T-1:'))?.text ?? '', /died \d+ times before any step/);
});

test('a job that keeps dying at start files one engine fix under its outcome after its tries, and asks nothing', async () => {
  const { local } = await import('../adapters/tracker/local.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'of-startfix-'));
  const db = open(join(dir, 'engine.db'));
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review', body: 'Goal\n\nDone when:\n- First' });
  db.upsertTicket({ id: 'T-1', source: 'local', title: 't', job: 'build', parent: 'O-1', outcome: 'O-1', line: 1, intent: 'open' });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { steps: [{ id: 'a', kind: 'code', code: 'noop' }] } },
    code: { noop: () => 1 }, adapters: { tracker: local({ db }) }, rules: { filing: { alarms: { under: 'FIXES', repo: 'engine' } } },
    policy: { startFails: 2 }, process: { db: dir, engine: join(dir, 'none.mjs') } });
  for (let i = 0; i < 6 && !db.ticket('T-1').blockers?.length; i++) {
    await ctl.tick();
    await ctl.settle?.();
    db.raw.prepare(`UPDATE runs SET claim_until=0 WHERE state='running'`).run();
  }
  const [fix, ...more] = db.tickets().filter(t => t.parent === 'O-1' && t.id !== 'T-1');
  assert.equal(more.length, 0, 'one fix ticket');
  assert.match(fix.title, /Fix the engine fault that stopped T-1: start-fail/);
  assert.deepEqual(db.ticket('T-1').blockers, [fix.id], 'the ticket waits on it');
  assert.equal(db.entries('T-1', 'question').length, 0, 'no question');
  assert.equal(db.runsOf('T-1')[0].end_reason, 'withdrawn');
  assert.equal(db.runsOf('T-1')[0].withdrawn_by, 'fix');
});
