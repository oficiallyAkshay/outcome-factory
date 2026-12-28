// The tracker's last pushed status is kept in the linear: family, whose values must be JSON: a plain word broke every push.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { pushStages } from '../adapters/tracker/core.mjs';

test('a status push records its last status in a db that checks the intake shape, and a repeat is skipped', async () => {
  const db = open(':memory:', { families: true });
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build', intent: 'open' });
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'running' } });
  const calls = [];
  const run = () => pushStages({ db, name: 'linear', out: { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' }, pushFrom: 'start',
    moveTo: async (id, s) => { calls.push(s); return true; }, comment: async () => {}, statusOf: async () => 'Todo', read: async () => ({ intent: 'open' }) });
  await run();
  assert.deepEqual(calls, ['In Progress']);
  assert.equal(db.kvJson('linear:last:T-1'), 'inprogress');
  await run();
  assert.deepEqual(calls, ['In Progress']);
});
