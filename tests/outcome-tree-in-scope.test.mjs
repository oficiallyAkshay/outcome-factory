// An outcome the engine files, and its whole tree, is in scope of a scoped Linear install whether or not the config lists it in
// `outcomes`; and the engine never writes a ticket's parent after it is filed (nothing moves a ticket into "Unplaced work" by itself).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `T ${id}`, sortOrder: -1, updatedAt: '2026-12-09T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, ...over });
const fake = issues => async (url, init) => {
  const body = JSON.parse(init.body);
  const data = /issues\(/.test(body.query) ? { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues } } : { issue: issues.find(i => i.identifier === body.variables.id) ?? null };
  return new Response(JSON.stringify({ data }), { status: 200 });
};

test('a ticket under an outcome the engine filed is read, though the config lists neither the outcome nor its ancestors', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-20', source: 'linear', title: 'Fix the findings of x', job: 'review', intent: 'held' }); // filed by the engine, no parent
  db.upsertTicket({ id: 'T-21', source: 'linear', title: 'Fix Repo findings', parent: 'T-20', job: 'review', intent: 'held' });
  const issues = [issue('T-1'), issue('T-20'), issue('T-21', { parent: { identifier: 'T-20' } }), issue('T-22', { parent: { identifier: 'T-21' } }), issue('T-30', { parent: { identifier: 'T-99' } })];
  const evs = await linear({ apiKey: 'k', team: 'T', fetchImpl: fake(issues), outcomes: ['T-1'] }).pull(db);
  assert.deepEqual(evs.map(e => e.ticket), ['T-1', 'T-20', 'T-21', 'T-22'], 'the filed tree is read, a stranger outside it is not');
});

test('the engine never writes a ticket\'s parent after filing it', () => {
  const src = readFileSync(new URL('../adapters/tracker/linear.mjs', import.meta.url), 'utf8');
  const writes = [...src.matchAll(/issueUpdate\(([^)]*)\)/g)].map(m => m[1]);
  assert.ok(writes.length > 0 && writes.every(w => !/parentId/.test(w)), 'no issueUpdate sets parentId');
  assert.ok(!/issueUpdate\([^)]*\bparent/.test(src));
});
