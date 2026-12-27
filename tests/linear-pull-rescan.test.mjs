// The Linear pull takes a parent or title change it once skipped (live finding, 2026-12-09: OSS-1934 kept its old parent and title in the engine).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { rescanOnce } from '../src/intake.mjs';

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `T ${id}`, sortOrder: -1, updatedAt: '2026-12-09T15:30:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, ...over });

test('a parent or title change made in Linear while the pull skipped it is taken once the tracker is read whole again, once per version', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-20', source: 'linear', title: 'Old title', parent: 'T-1', job: 'review', intent: 'held' });
  db.kv('linear:since', '2026-12-09T16:00:00.000Z'); db.kv('linear:roles-read', 1); // a database that has already had its one full pull for roles // past the change: a plain pull never sees it again
  const filters = [];
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body); filters.push((b.variables?.filter?.or?.[0] ?? b.variables?.filter)?.updatedAt?.gte ?? null);
    const nodes = [issue('T-20', { title: 'Fix the findings of the full re-audit', parent: null })];
    return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, outcomes: ['T-1'] });
  assert.equal(rescanOnce(db, 2), true);
  assert.equal(rescanOnce(db, 2), false, 'a repeat does nothing');
  const evs = await t.pull(db);
  assert.equal(filters[0], null, 'the next pull reads the whole team');
  const ev = evs.find(e => e.ticket === 'T-20');
  assert.ok(ev, 'the changed ticket is read');
  assert.equal(ev.payload.parent, null);
  assert.equal(ev.payload.title, 'Fix the findings of the full re-audit');
  evs.commit();
  await t.pull(db);
  assert.notEqual(filters[1], null, 'after that the pull reads from its position again');
});
