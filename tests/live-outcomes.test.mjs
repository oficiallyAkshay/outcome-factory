// A new outcome listed in a workstream is read with no engine restart (owner, 2026-12-09: it is only data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { laneOutcomes } from '../src/engine.mjs';

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `T ${id}`, sortOrder: -1, updatedAt: '2026-12-09T15:30:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, ...over });

test('an outcome added to a workstream comes in on the next pull, with its old tickets', async () => {
  const db = open(':memory:');
  db.kv('linear:since', '2026-12-09T16:00:00.000Z'); db.kv('linear:signs-read', 1);
  const filters = [];
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body); filters.push(b.variables?.filter?.updatedAt?.gte ?? null);
    return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue('T-9')] } } }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, outcomes: ['T-1'] });
  assert.equal((await t.pull(db)).length, 0, 'not listed yet');
  t.include(laneOutcomes({ lanes: [{ id: 'a', outcomes: ['T-9'] }] }));
  const evs = await t.pull(db);
  assert.equal(filters[1], null, 'the team is read whole once');
  assert.ok(evs.some(e => e.ticket === 'T-9'));
  evs.commit();
  await t.pull(db);
  assert.notEqual(filters[2], null);
});

test('a listed outcome the engine does not hold is read after a start too, once', async () => {
  const db = open(':memory:');
  db.kv('linear:since', '2026-12-09T16:00:00.000Z'); db.kv('linear:signs-read', 1);
  const filters = [];
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body); filters.push(b.variables?.filter?.updatedAt?.gte ?? null);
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
