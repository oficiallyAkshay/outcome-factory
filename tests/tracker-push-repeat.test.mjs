// A stage entry that maps to the status already pushed for the ticket reads and writes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { pushStages } from '../adapters/tracker/core.mjs';

const OUT = { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' };

test('a running entry that maps to the status already pushed reads and writes nothing', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build', intent: 'open' });
  const writes = [], reads = [];
  const push = () => pushStages({ db, name: 'linear', out: OUT, pushFrom: 'start', moveTo: async (id, s) => { writes.push(s); return true; }, comment: async () => {}, statusOf: async () => 'x', read: async () => { reads.push(1); return { intent: 'open' }; } });
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'running' }, key: 'k' + Math.random() });
  await push();
  assert.deepEqual(writes, ['In Progress']);
  const readsAfterFirst = reads.length;
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'waiting' }, key: 'k' + Math.random() });
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'running' }, key: 'k' + Math.random() });
  await push();
  assert.deepEqual(writes, ['In Progress'], 'no second write');
  assert.equal(reads.length, readsAfterFirst, 'no read');
});
