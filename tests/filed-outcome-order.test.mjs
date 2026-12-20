// A new outcome waits on what it must follow (owner, 2026-12-12: "2605 also got misfiled to top of tree"). The filer names the open
// outcomes or tickets in `after`; the engine makes them blockers and places a new top outcome right behind the last of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileTree } from '../src/outcome-file.mjs';
import { filingContext, planErrors } from '../src/filing.mjs';

const world = () => {
  const db = open(':memory:');
  const top = (id, extra = {}) => { db.upsertTicket({ id, source: 's', title: id, body: 'Goal.\n\n## Done when\n- It holds\n', job: 'review', intent: 'open', lane: 'L', ...extra }); db.upsertTicket({ id: `${id}-c`, source: 's', title: `${id} work`, parent: id, job: 'build', intent: 'open', lane: 'L' }); };
  top('A'); top('B'); top('S'); top('Z');
  db.upsertTicket({ id: 'S-audit', source: 's', title: 'Audit', parent: 'S', job: 'build', intent: 'open', lane: 'L' });
  for (const [id, order] of [['A', 1], ['B', 2], ['S', 3], ['Z', 9]]) db.placeOutcome(id, { order });
  return { db, tracker: local({ db }) };
};
const plan = after => ({ title: 'Fix the findings of S', goal: 'Fix them.', ...(after ? { after } : {}), children: [{ title: 'Fix one', body: 'b', done: ['d'], repo: 'r' }] });

test('a new top outcome gets the outcomes it names in `after` as blockers, and sits right behind the last of them', async () => {
  const { db, tracker } = world();
  const x = await fileTree(db, { tracker }, {}, { key: 'k', parent: 'S', source: 'S', plan: plan(['A', 'B']), beside: true, screened: true });
  assert.deepEqual([...db.ticket(x.head).blockers].sort(), ['A', 'B']);
  const ids = db.outcomes().map(o => o.id);
  assert.equal(ids.indexOf(x.head), ids.indexOf('B') + 1);
});

test('`after` drops closed tickets, unknown ids and the source itself', async () => {
  const { db, tracker } = world();
  db.upsertTicket({ id: 'A', source: 's', intent: 'closed' });
  const x = await fileTree(db, { tracker }, {}, { key: 'k', parent: 'S', source: 'S', plan: plan(['A', 'NOPE', 'S', 'S-audit']), beside: true, screened: true });
  assert.deepEqual(db.ticket(x.head).blockers, ['S'], 'a ticket under another outcome becomes the outcome link');
});

test('the filer sees the work stream queue in graph order, and the plan schema takes `after`', () => {
  const { db } = world();
  const ctx = filingContext(db, {}, db.ticket('S'));
  assert.deepEqual(ctx.queue.map(q => q.id), ['A', 'B', 'S', 'Z']);
  assert.deepEqual(planErrors(plan(['A'])), []);
});
