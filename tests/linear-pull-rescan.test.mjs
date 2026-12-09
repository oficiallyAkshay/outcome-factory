// The Linear pull takes a parent or title change it once skipped (live finding, 2026-12-09: OSS-1934 kept its old parent and title in the engine).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `T ${id}`, sortOrder: -1, updatedAt: '2026-12-09T15:30:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, ...over });

test('a parent or title change made in Linear while the pull skipped it is taken at the next pull, once the read position is past it', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-20', source: 'linear', title: 'Old title', parent: 'T-1', job: 'review', intent: 'held' });
  db.kv('linear:since', '2026-12-09T16:00:00.000Z'); // past the change: a plain pull never sees it again
  const filters = [];
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body); filters.push(b.variables?.filter?.updatedAt?.gte ?? null);
    const nodes = [issue('T-20', { title: 'Fix the findings of the full re-audit', parent: null })];
    return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, outcomes: ['T-1'] });
  const evs = await t.pull(db);
  assert.ok(filters[0] < '2026-12-09T16:00:00.000Z', 'the first pull looks back past the read position');
  const ev = evs.find(e => e.ticket === 'T-20');
  assert.ok(ev, 'the changed ticket is read');
  assert.equal(ev.payload.parent, null);
  assert.equal(ev.payload.title, 'Fix the findings of the full re-audit');
  evs.commit();
  await t.pull(db);
  assert.equal(filters[1], '2026-12-09T16:00:00.000Z', 'after one rescan the pull reads from its position again');
});
