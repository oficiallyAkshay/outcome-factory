// A blocker closed in the tracker (done or cancelled) before the board ever read it holds nothing: the Linear pull reads each
// blocker's state type with the relation. One the tracker reports open still holds, and so does one whose state is unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { explain, isReady } from './fixtures/router-view.mjs';
import { layoutOf } from '../src/lanes.mjs';

const ALL = layoutOf([{ id: 'l', catchAll: true, slots: 2 }], 0, []);
const rel = (id, type) => ({ type: 'blocks', issue: { identifier: id, ...(type ? { state: { type } } : {}) } });
const issue = (id, blocks = [], parent = null) => ({ id: `u-${id}`, identifier: id, title: `T ${id}`, description: 'x', sortOrder: -1, updatedAt: '2026-12-11T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: parent ? { identifier: parent } : null, project: null, labels: { nodes: [{ name: 'repo:x' }] },
  inverseRelations: { nodes: blocks }, children: { nodes: [] } });

async function board(nodes) {
  const fetchImpl = async () => new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 });
  const db = open(':memory:');
  for (const e of await linear({ apiKey: 'k', team: 'T', fetchImpl }).pull(db)) db.upsertTicket({ ...e.payload, source: 'linear' });
  return db;
}

test('a ticket whose only blocker is done or cancelled in the tracker and not on the board runs', async () => {
  const db = await board([issue('T-1', [rel('T-90', 'completed')]), issue('T-2', [rel('T-91', 'canceled')])]);
  assert.equal(db.ticket('T-90'), undefined, 'the blocker is not on the board');
  assert.deepEqual(db.ticket('T-1').closedBlockers, ['T-90']);
  for (const id of ['T-1', 'T-2']) {
    assert.doesNotMatch(explain(db, id, ALL), /Blocked by/, id);
    assert.equal(isReady(db, db.ticket(id)), true, id);
  }
});

test('a blocker not on the board that is open in the tracker, or of unknown state, still holds', async () => {
  const db = await board([issue('T-1', [rel('T-90', 'started')]), issue('T-2', [rel('T-91')]), issue('T-3', [rel('T-92', 'completed'), rel('T-93', 'unstarted')])]);
  assert.match(explain(db, 'T-1', ALL), /Blocked by T-90/);
  assert.match(explain(db, 'T-2', ALL), /Blocked by T-91/);
  assert.match(explain(db, 'T-3', ALL), /Blocked by T-93$/, 'only the open one is named');
});

test('an outcome whose blocker is closed in the tracker and not on the board holds nothing under it', async () => {
  const db = await board([{ ...issue('T-1', [rel('T-90', 'completed')]), children: { nodes: [{ id: 'k' }] } }, issue('T-2', [], 'T-1')]);
  assert.doesNotMatch(explain(db, 'T-2', ALL), /blocked/i);
});

test('a blocker on the board keeps its own rules: its stored state wins over the closed list', async () => {
  const db = await board([issue('T-1', [rel('T-5', 'completed')]), issue('T-5')]);
  assert.match(explain(db, 'T-1', ALL), /Blocked by T-5/, 'the board still reads T-5 open, so it holds');
});

test('a webhook carries no blockers, so it keeps the stored closed list', async () => {
  const db = await board([issue('T-1', [rel('T-90', 'completed')])]);
  const { hook } = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => { throw new Error('no call'); } });
  const d = { id: 'u-T-1', identifier: 'T-1', title: 'renamed', description: 'x', sortOrder: -1, updatedAt: '2026-12-11T01:00:00.000Z', state: { name: 'Todo', type: 'unstarted' }, labels: [{ name: 'repo:x' }] };
  const e = hook.event({ type: 'Issue', action: 'update', data: d, webhookTimestamp: 5 }, { db, now: () => 5 });
  assert.equal('closedBlockers' in e.payload, false);
  db.upsertTicket({ ...e.payload, source: 'linear' });
  assert.equal(db.ticket('T-1').title, 'renamed');
  assert.deepEqual(db.ticket('T-1').closedBlockers, ['T-90']);
});
