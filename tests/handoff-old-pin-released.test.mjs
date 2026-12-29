// A run pinned to this machine by an old failed handoff save is released at once when a free place exists: it starts again from the
// remote main there, and a restart whose cleanup of old branches fails still drops the run's worktree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

test('a run with an old handoff alarm restarts from the remote main on the first failed save', async () => {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const make = { id: 'make', kind: 'code', run: 'make' }, push = { id: 'push', kind: 'code', run: 'push' };
  const build = { id: 'build', steps: [make, push] };
  const restarts = [];
  const agent = {
    remoteSlots: remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }),
    handOff: async () => { throw new Error('the saved commits could not be folded (w.test is not a function), so nothing was pushed'); },
    restartFromMain: async ({ run }) => { restarts.push(run); return []; },
  };
  const code = { make: () => ({ ok: true }), push: () => ({ ok: true }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 2 }], slots: 2, runbooks: { build }, code, adapters: { agent }, log: () => {} });
  db.upsertTicket({ id: 'a1', source: 'test', job: 'build', repo: 'x' });
  assert.ok(db.startRun({ id: 'a1#1', ticket: 'a1', job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
  db.setStep('a1#1', 'build/make', 'done', { status: 'done' });
  db.setStep('a1#1', 'build/push', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: 'cannot lock ref', until: { kind: 'time', at: db.now() + 5 } });
  assert.ok(db.moveRun('a1#1', ['running'], 'waiting'));
  db.alarm({ key: 'handoff:a1#1', ticket: 'a1', text: 'a1 cannot move to another machine: an old failure' });
  for (let i = 0; i < 20; i++) db.now();
  await ctl.tick();
  assert.deepEqual(restarts, ['a1#1']);
  assert.equal(db.kv(`${PLACE}a1#1`), 'remote');
  await ctl.settle();
});
