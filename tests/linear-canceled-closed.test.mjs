// A Linear issue in a Canceled or Duplicate state (state type canceled) is cancelled in the engine, whatever the config maps those names to:
// it is no open child of its outcome (owner, 2026-12-09: OSS-1922 and others counted as open work under OSS-1921).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { explain } from './fixtures/router-view.mjs';
import { layoutOf } from '../src/lanes.mjs';

const issue = (id, state, parent) => ({ id: `u-${id}`, identifier: id, title: `T ${id}`, description: 'x', sortOrder: -1, updatedAt: '2026-12-09T00:00:00.000Z', state, parent: parent ? { identifier: parent } : null,
  project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, children: { nodes: [] } });

test('Canceled and Duplicate issues are cancelled tickets, and they no longer count as open children', async () => {
  const states = { in: { Canceled: 'stopped', Duplicate: 'stopped', 'To Do': 'ready' } };
  const nodes = [issue('T-1', { name: 'To Do', type: 'unstarted' }), issue('T-2', { name: 'Canceled', type: 'canceled' }, 'T-1'), issue('T-3', { name: 'Duplicate', type: 'canceled' }, 'T-1'), issue('T-4', { name: 'To Do', type: 'unstarted' }, 'T-1')];
  const fetchImpl = async () => new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 });
  const db = open(':memory:');
  for (const id of ['T-2', 'T-3']) db.upsertTicket({ id, source: 'linear', title: 'was open', parent: 'T-1', job: 'build', intent: 'open' }); // the engine held them as open work
  for (const e of await linear({ apiKey: 'k', team: 'T', fetchImpl, states }).pull(db)) { const { stage, ...t } = e.payload; db.upsertTicket({ ...t, source: 'linear' }); }
  assert.equal(db.ticket('T-2').intent, 'cancelled');
  assert.equal(db.ticket('T-3').intent, 'cancelled');
  assert.equal(db.ticket('T-2').stage, 'stopped');
  assert.equal(db.ticket('T-4').intent, 'open');
  assert.equal(explain(db, 'T-1', layoutOf([{ id: 'l', catchAll: true, slots: 1 }], 0, [])), 'waits for 1 open child ticket');
});
