// A handoff save that fails never pins a run to this machine: the word screen reads plain word sources (no "w.test is not a function"),
// and a save that failed 3 times restarts the run from the remote main on the free place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { screenText } from '../src/screen.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

test('screenText reads word sources and does not throw "w.test is not a function"', () => {
  assert.deepEqual(screenText({ page: 'a hidden-name here' }, ['hidden-name']).map(s => s.rule), ['private-words']);
  assert.deepEqual(screenText({ page: 'plain' }, ['hidden-name']), []);
});

test('a save that failed 3 times restarts the run from the remote main on a free place', async () => {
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
  for (let i = 0; i < 20; i++) db.now();
  for (let i = 0; i < 4 && !restarts.length; i++) await ctl.tick();
  assert.deepEqual(restarts, ['a1#1']);
  assert.equal(db.kv(`${PLACE}a1#1`), 'remote');
  await ctl.settle();
});
