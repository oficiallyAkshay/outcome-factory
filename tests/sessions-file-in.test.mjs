// The engine never writes an outcome's first tickets: an outcome with a Done-when line that no session ticket serves starts nothing
// and reads "Not fully filed". The after-build path, a review that files a fix for a line it found unmet, stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { holdReason, NOT_FILED } from '../src/router.mjs';
import { unfiledPass, UNFILED_KEY } from '../src/unstick.mjs';
import { local } from '../adapters/tracker/local.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const BODY = '## Done when\n- first\n- second';
// A review that finds every line unmet and writes a ticket for each.
const more = () => ({ status: 'done', result: 'two lines are missing', verdict: 'more',
  lines: [1, 2].map(line => ({ line, result: 'not met', value: 'none', evidence: 'no merged work' })),
  tickets: [1, 2].map(line => ({ title: `Make line ${line} true`, body: 'Done when\n- it holds', line, repo: 'r' })) });

function world(agent = more) {
  const db = open(':memory:');
  const runs = [];
  const adapters = { tracker: local({ db }), agent: { run: a => { runs.push(a.ticket.id); return agent(db, a); } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW, build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] } }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Parent: two things hold', body: BODY });
  return { db, c, runs };
}
const made = db => db.children('G').filter(k => /^Make line/.test(k.title ?? '')).map(k => k.line).sort();

test('an outcome with a line no session ticket serves is held as not fully filed and starts no run', async () => {
  const { db, c, runs } = world(() => ({ status: 'done', result: 'built' }));
  db.kv(UNFILED_KEY, '[]');
  db.upsertTicket({ id: 'S1', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Build the first thing' });
  const hold = holdReason(db, db.ticket('G'));
  assert.equal(hold?.code, 'unfiled');
  assert.deepEqual(hold.lines, [2]);
  assert.ok(hold.text.startsWith(NOT_FILED), hold.text);
  await c.tick(); await c.settle();
  assert.deepEqual(runs, [], 'no review ran');
  assert.equal(db.runsOf('G').length, 0);
});

test('an engine-written line ticket does not count as filed', () => {
  const { db } = world();
  db.upsertTicket({ id: 'S1', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Build the first thing' });
  db.upsertTicket({ id: 'E2', source: 's', parent: 'G', job: 'build', intent: 'open', repo: 'r', line: 2, title: 'Make this true: second' });
  assert.equal(holdReason(db, db.ticket('G'))?.code, 'unfiled');
});

test('the scheduler files no ticket and runs no review for an outcome filed with no tickets', async () => {
  const { db, c, runs } = world();
  db.kv(UNFILED_KEY, '[]'); // the one-time question already ran: only the hold keeps the outcome from starting
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.deepEqual(runs, [], 'no agent ran');
  assert.equal(db.runsOf('G').length, 0, 'no review run');
  assert.deepEqual(db.children('G'), [], 'no ticket filed');
});

test('a fully filed outcome reviews after its build and files a fix for the line it found unmet', async () => {
  const { db, c, runs } = world();
  db.upsertTicket({ id: 'S1', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Build the first thing' });
  db.upsertTicket({ id: 'S2', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line: 2, title: 'Build the second thing' });
  assert.equal(holdReason(db, db.ticket('G')), null);
  await c.tick(); await c.settle();
  assert.deepEqual(runs, ['G'], 'the review ran');
  assert.deepEqual(made(db), [1, 2], 'a fix ticket for each unmet line');
});

test('open outcomes with an empty line are named once, in one question, and get no ticket', async () => {
  const { db } = world();
  db.upsertTicket({ id: 'H', source: 's', job: 'review', intent: 'open', title: 'Parent: another', body: '## Done when\n- only' });
  const adapters = { tracker: local({ db }) };
  assert.deepEqual((await unfiledPass(db, adapters)).sort(), ['G', 'H']);
  const q = db.openQuestion('G');
  assert.ok(q, 'one question on the first outcome');
  assert.match(JSON.stringify(q), /2 open outcomes/);
  assert.equal(db.openQuestion('H'), null, 'not a second question');
  assert.notEqual(db.kv(UNFILED_KEY), null);
  assert.deepEqual(await unfiledPass(db, adapters), [], 'named once');
  assert.deepEqual(db.children('G'), []);
  assert.deepEqual(db.children('H'), []);
});
