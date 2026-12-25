// A ticket closed in the tracker while the engine was down is closed on the board after the next start, with one read at start and none on a normal tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { pullAndTick } from '../src/intake.mjs';

const issue = (id, state) => ({ id: `u-${id}`, identifier: id, title: `T ${id}`, description: 'x', sortOrder: -1, updatedAt: '2026-12-24T00:00:00.000Z', state, parent: null,
  project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, children: { nodes: [] } });

test('an open ticket the tracker holds closed is closed at the first tick, in pages by number, and no later tick asks again', async () => {
  const db = open(':memory:');
  const ctl = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [] } }, code: {} });
  for (let n = 1; n <= 250; n++) db.upsertTicket({ id: `T-${n}`, source: 'linear', title: `old ${n}`, job: 'build', intent: 'open' });
  db.kv('linear:since', '2026-12-25T00:00:00.000Z'); db.kv('linear:roles-read', 1); db.kv('linear:whole-at', String(Date.now())); // a plain pull: it never sees the older close
  const asks = [];
  const fetchImpl = async (url, init) => {
    const f = JSON.parse(init.body).variables?.filter ?? {};
    if (!f.number) return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }), { status: 200 });
    asks.push(f.number.in.length);
    const nodes = f.number.in.includes(7) ? [issue('T-7', { name: 'Done', type: 'completed' })] : [];
    return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 });
  };
  const tracker = linear({ apiKey: 'k', team: 'T', fetchImpl });
  const tick = () => pullAndTick({ cfg: { pullBackoffSeconds: 0 }, db, adapters: { tracker }, ctl }, { warn: m => { if (!/push/.test(m)) assert.fail(m); } });
  await tick(); await ctl.settle();
  assert.deepEqual(asks, [100, 100, 50]);
  assert.equal(db.ticket('T-7').intent, 'closed');
  assert.equal(db.ticket('T-8').intent, 'open');
  await tick(); await tick();
  assert.deepEqual(asks, [100, 100, 50], 'a normal tick makes no such read');
});
