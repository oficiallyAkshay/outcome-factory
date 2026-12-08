// One record for each stop that needs the owner: its kind and the owner's class.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun } from '../src/runner.mjs';

const failing = (err, adapters = {}) => ({
  runbooks: { bad: { id: 'bad', steps: [{ id: 'a', kind: 'code', run: 'boom' }] } },
  code: { boom: () => { throw err; } }, waits: {}, adapters,
});
async function stop(db, id, engine) {
  if (!db.ticket(id)) db.upsertTicket({ id, source: 'test', job: 'bad' });
  const run = `${id}#${db.runs(`ticket='${id}'`).length + 1}`;
  db.startRun({ id: run, ticket: id, job: 'bad' });
  await executeRun(db, run, engine);
}

test('a stop has a typed kind and the owner\'s class from the config list', async () => {
  const db = open(':memory:');
  await stop(db, 'T-1', failing(Object.assign(new Error('a push the remote refused'), { kind: 'refused', class: 'security' })));
  await stop(db, 'T-2', failing(Object.assign(new Error('odd'), { class: 'weather' })));
  await stop(db, 'T-3', failing(Object.assign(new Error('spend'), { class: 'cost' }), { classes: ['cost', 'other'] }));
  const last = id => db.entries(id, 'finding').at(-1).body;
  assert.deepEqual([last('T-1').kind, last('T-1').class], ['refused', 'security']);
  assert.deepEqual([last('T-2').kind, last('T-2').class], ['fatal', 'other'], 'a class outside the list is other');
  assert.equal(last('T-3').class, 'cost', 'an install gives its own list');
});
