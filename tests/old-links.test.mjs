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
