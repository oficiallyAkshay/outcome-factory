import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `Title ${id}`, sortOrder: -1, updatedAt: '2026-12-01T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] },
  inverseRelations: { nodes: [] }, comments: { nodes: [] }, ...over });

// A fake Linear that answers an issues query with the given issues.
const fakeLinear = issues => {
  const queries = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    queries.push(body.query);
    const data = /issues\(/.test(body.query) ? { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues } }
      : { issue: issues.find(i => i.identifier === body.variables.id) ?? null };
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  return { fetchImpl, queries };
};

test('the-priority-comes-from-the-tracker-and-is-stored-on-the-ticket', async () => {
  const f = fakeLinear([issue('T-1', { priority: 1 }), issue('T-2', { priority: 3 }), issue('T-3')]);
  const evs = await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl }).pull();
  assert.match(f.queries[0], /\bpriority\b/, 'the pull asks the tracker for the priority');
  const db = open();
  for (const e of evs) db.upsertTicket({ ...e.payload, source: 'linear' });
  assert.equal(db.ticket('T-1').priority, 1, 'Linear priority 1 is Urgent');
  assert.equal(db.ticket('T-2').priority, 3);
  assert.equal(db.ticket('T-3').priority, 0, 'no priority is 0');
  // A later update that does not say the priority keeps the stored one.
  db.upsertTicket({ id: 'T-1', source: 'linear', title: 'renamed' });
  assert.equal(db.ticket('T-1').priority, 1);
});
