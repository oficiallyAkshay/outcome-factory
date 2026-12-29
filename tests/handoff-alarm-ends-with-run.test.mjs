// The alarm of a failed handoff save ("cannot move to another machine") stands for a run that is pinned here. When that run ends
// (cancelled, done, failed), nothing is pinned any more: the alarm goes with the run, so the board never shows a pin that is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

test('a handoff alarm of a run that ended is cleared, and one of a waiting run stays', async () => {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const make = { id: 'make', kind: 'code', run: 'make' };
  const build = { id: 'build', steps: [make] };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 2 }], slots: 2, runbooks: { build }, code: { make: () => ({ ok: true }) }, adapters: {}, log: () => {} });
  for (const id of ['a1', 'a2']) db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' });
  assert.ok(db.startRun({ id: 'a1#1', ticket: 'a1', job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
  assert.ok(db.startRun({ id: 'a2#1', ticket: 'a2', job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
  db.setStep('a2#1', 'build/make', 'waiting', { retryAt: db.now() + 600_000, tries: 0, faults: 1, kind: 'transient', error: 'x', until: { kind: 'time', at: db.now() + 600_000 } });
  assert.ok(db.moveRun('a2#1', ['running'], 'waiting'));
  assert.ok(db.moveRun('a1#1', ['running'], 'cancelled'));
  db.alarm({ key: 'handoff:a1#1', ticket: 'a1', text: 'a1 cannot move to another machine: an old failure' });
  db.alarm({ key: 'handoff:a2#1', ticket: 'a2', text: 'a2 cannot move to another machine: a live failure' });
  await ctl.tick();
  assert.equal(db.alarmed('handoff:a1#1').count, 0);
  assert.equal(db.alarmed('handoff:a2#1').count, 1);
  await ctl.settle();
});
