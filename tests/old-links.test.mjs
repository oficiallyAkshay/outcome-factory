// Old links between tickets of two outcomes turn into one link between the outcomes (src/old-links.mjs): a converted link, two links
// that become one, a skipped loop, finished work left alone, and a second run that changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCrossingFix, crossingReport, applyCrossingFix } from '../src/old-links.mjs';

// Two outcomes with two tickets each; `links` is [waiter, blocker] pairs; `stages` sets a stage by id.
function board(links = [], stages = {}) {
  const t = [{ id: 'O-1', title: 'Parent: one' }, { id: 'O-2', title: 'Parent: two' },
    { id: 'A-1', parent: 'O-1' }, { id: 'A-2', parent: 'O-1' }, { id: 'B-1', parent: 'O-2' }, { id: 'B-2', parent: 'O-2' },
    { id: 'O-3', title: 'Parent: three' }, { id: 'C-1', parent: 'O-3' }];
  return t.map(x => ({ ...x, stage: stages[x.id] ?? 'ready', blockers: links.filter(([w]) => w === x.id).map(([, b]) => b) }));
}
// What the blockers route does to the list: add and remove on one ticket.
function route(tickets) {
  const calls = [];
  const put = async (id, { add = [], remove = [] }) => {
    calls.push([id, { add, remove }]);
    for (const t of tickets) if (t.id === id) t.blockers = [...new Set([...t.blockers, ...add])].filter(b => !remove.includes(b));
  };
  return { calls, put };
}

test('a crossing link turns into one outcome link and the ticket link comes off', async () => {
  const tickets = board([['A-1', 'B-1']]);
  const plan = planCrossingFix(tickets);
  assert.deepEqual(plan.conversions, [{ waiter: 'O-1', blocker: 'O-2', links: [{ waiter: 'A-1', blocker: 'B-1' }], newlyWait: ['A-2'] }]);
  const r = crossingReport(plan);
  assert.deepEqual([r.linksConverted, r.outcomeLinks, r.newlyWait, r.skipped], [1, 1, 1, 0]);
  assert.deepEqual(r.lines, ['O-1 waits on O-2: replaces A-1->B-1; newly wait: 1']);
  const { calls, put } = route(tickets);
  assert.deepEqual(await applyCrossingFix(plan, put), []);
  assert.deepEqual(calls, [['O-1', { add: ['O-2'], remove: [] }], ['A-1', { add: [], remove: ['B-1'] }]], 'the outcome link goes on before the ticket link comes off');
  assert.deepEqual(tickets.find(t => t.id === 'O-1').blockers, ['O-2']);
  assert.deepEqual(tickets.find(t => t.id === 'A-1').blockers, []);
});

test('two crossing links between the same outcomes become one outcome link', () => {
  const plan = planCrossingFix(board([['A-1', 'B-1'], ['A-2', 'B-2']]));
  assert.equal(plan.conversions.length, 1);
  assert.deepEqual(plan.conversions[0].links, [{ waiter: 'A-1', blocker: 'B-1' }, { waiter: 'A-2', blocker: 'B-2' }]);
  assert.deepEqual(plan.conversions[0].newlyWait, [], 'both tickets already waited');
  const r = crossingReport(plan);
  assert.deepEqual([r.linksConverted, r.outcomeLinks, r.newlyWait], [2, 1, 0]);
});

test('an outcome link that is already there is kept and only the ticket link comes off', async () => {
  const tickets = board([['O-1', 'O-2'], ['A-1', 'B-1']]);
  const plan = planCrossingFix(tickets);
  assert.equal(plan.conversions[0].had, true);
  assert.deepEqual(plan.conversions[0].newlyWait, [], 'the outcome already waited, so no ticket newly waits');
  assert.deepEqual([crossingReport(plan).outcomeLinks, crossingReport(plan).newlyWait], [0, 0]);
  const { calls, put } = route(tickets);
  await applyCrossingFix(plan, put);
  assert.deepEqual(calls, [['A-1', { add: [], remove: ['B-1'] }]]);
});

test('a conversion that would make a loop is skipped and listed, never forced', async () => {
  const tickets = board([['O-2', 'O-1'], ['A-1', 'B-1']]);
  const plan = planCrossingFix(tickets);
  assert.deepEqual(plan.conversions, []);
  assert.equal(plan.skipped.length, 1);
  assert.match(plan.skipped[0].why, /O-1 and O-2 would wait on each other|wait on itself/);
  const r = crossingReport(plan);
  assert.equal(r.skipped, 1);
  assert.match(r.lines[0], /^skipped O-1 waits on O-2 \(A-1->B-1\): /);
  const { calls, put } = route(tickets);
  await applyCrossingFix(plan, put);
  assert.deepEqual(calls, [], 'nothing is written for a skipped loop');
});

test('links to or from finished or cancelled work are left alone', () => {
  assert.deepEqual(planCrossingFix(board([['A-1', 'B-1']], { 'B-1': 'done' })).conversions, []);
  assert.deepEqual(planCrossingFix(board([['A-1', 'B-1']], { 'A-1': 'stopped' })).conversions, []);
  assert.deepEqual(planCrossingFix(board([['A-1', 'B-1']], { 'O-2': 'done' })).conversions, [], 'a finished outcome at one end');
});

test('links inside one outcome and between two outcomes are not touched', () => {
  assert.deepEqual(planCrossingFix(board([['A-1', 'A-2'], ['O-1', 'O-2']])), { conversions: [], skipped: [] });
});

test('a second run changes nothing', async () => {
  const tickets = board([['A-1', 'B-1'], ['A-2', 'B-2'], ['O-1', 'O-3'], ['C-1', 'A-1']]);
  const first = planCrossingFix(tickets);
  assert.equal(first.conversions.length, 1, 'O-1 waits on O-2');
  assert.equal(first.skipped.length, 1);
  const { calls, put } = route(tickets);
  await applyCrossingFix(first, put);
  const n = calls.length;
  const again = planCrossingFix(tickets);
  assert.deepEqual(again.conversions, []);
  assert.deepEqual(again.skipped.map(s => [s.waiter, s.blocker]), first.skipped.map(s => [s.waiter, s.blocker]), 'the same loop is listed again');
  await applyCrossingFix(again, put);
  assert.equal(calls.length, n);
});

test('a refused outcome link leaves the ticket link on and is reported', async () => {
  const tickets = board([['A-1', 'B-1']]);
  const calls = [];
  const failed = await applyCrossingFix(planCrossingFix(tickets), async (id, b) => { calls.push(id); throw new Error('HTTP 400 loop'); });
  assert.deepEqual(failed, [{ waiter: 'O-1', blocker: 'O-2', error: 'HTTP 400 loop' }]);
  assert.deepEqual(calls, ['O-1']);
});

// A tracker move that puts a ticket under another outcome: the engine reads it, and on the same tick its links that now cross two
// outcomes become one outcome link, through the blockers route's writer (the tracker hears block and unblock).
async function moveA1(outcomeLink) {
  const { open } = await import('../src/db.mjs');
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 't', job: 'review' });
  db.upsertTicket({ id: 'O-2', source: 't', job: 'review', blockers: outcomeLink ? ['O-1'] : [] });
  for (const [id, parent, blockers] of [['A-1', 'O-1', []], ['A-2', 'O-1', ['A-1']], ['B-1', 'O-2', []]]) db.upsertTicket({ id, source: 't', job: 'build', parent, blockers });
  const calls = [];
  const tracker = { name: 't', block: async (blocker, waiter) => calls.push(['block', waiter, blocker]), unblock: async (blocker, waiter) => calls.push(['unblock', waiter, blocker]) };
  db.addEvent({ key: 'move', source: 't', type: 'ticket.upsert', payload: { id: 'A-1', parent: 'O-2' } });
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 0 }], slots: 0, adapters: { tracker } });
  await c.tick(); await c.settle();
  return { db, calls };
}

test('a tracker move that makes a link cross two outcomes turns it into one outcome link', async () => {
  const { db, calls } = await moveA1(false);
  assert.equal(db.ticket('A-1').parent, 'O-2');
  assert.deepEqual(db.ticket('O-1').blockers, ['O-2'], 'the waiting outcome waits on the blocking outcome');
  assert.deepEqual(db.ticket('A-2').blockers, [], 'the ticket link is removed');
  assert.deepEqual(calls, [['block', 'O-1', 'O-2'], ['unblock', 'A-2', 'A-1']], 'the tracker writes the outcome link first');
});

test('a move whose conversion would loop keeps the ticket link and names the loop on the card', async () => {
  const { db, calls } = await moveA1(true);
  assert.deepEqual(db.ticket('A-2').blockers, ['A-1'], 'the link stays');
  assert.deepEqual(db.ticket('O-1').blockers, [], 'no outcome link is made');
  assert.deepEqual(calls, []);
  const f = db.entries('A-2', 'finding').map(x => x.body.error);
  assert.equal(f.length, 1);
  assert.match(f[0], /A-2 waits on A-1.*O-1 waits on O-2 would loop, O-1 and O-2 would wait on each other/);
});
