// A pick-wait mark ends with its ticket, and a fired timer leaves no undo entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { scheduler } from '../src/scheduler.mjs';

test('1000 fired timers leave an empty undo list', async () => {
  const s = scheduler();
  for (let i = 0; i < 1000; i++) s.timeout(() => {}, 0);
  assert.equal(s.pending, 1000);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(s.pending, 0);
  s.close();
});

test('a cancelled waiting ticket keeps no pick-wait mark', async () => {
  const db = open(':memory:');
  const build = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks: { build }, code: { make: () => ({ ok: true }) }, log: () => {} });
  db.upsertTicket({ id: 'c1', source: 'test', job: 'build', repo: 'x' });
  db.kv('pickwait:c1', db.now());
  db.setIntent('c1', 'cancelled');
  await ctl.tick();
  assert.equal(db.kv('pickwait:c1'), null);
});
