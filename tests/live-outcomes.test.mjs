// An outcome the tracker scope lists is read even when the engine does not hold it yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `T ${id}`, sortOrder: -1, updatedAt: '2026-12-09T15:30:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, ...over });

test('a listed outcome the engine does not hold is read after a start too, once', async () => {
  const db = open(':memory:');
  db.kv('linear:since', '2026-12-09T16:00:00.000Z'); db.kv('linear:roles-read', 1);
  const filters = [];
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body); filters.push((b.variables?.filter?.or?.[0] ?? b.variables?.filter)?.updatedAt?.gte ?? null);
    return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue('T-9')] } } }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, outcomes: ['T-9', 'T-gone'] });
  const evs = await t.pull(db);
  assert.equal(filters[0], null);
  assert.ok(evs.some(e => e.ticket === 'T-9'));
  evs.commit();
  await t.pull(db);
  assert.notEqual(filters[1], null, 'an outcome that no read can find is not asked for again');
});
