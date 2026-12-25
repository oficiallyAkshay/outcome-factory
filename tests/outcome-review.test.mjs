// The outcome review: a parent ticket's job. Its open children hold it; when they settle, the review
// closes the outcome, writes the next tickets, or asks. Each review is one run, so the loop needs no loop step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { isReady } from './fixtures/router-view.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { takeNote } from '../src/questions.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];

// A tracker that makes tickets in memory, as Linear would.
function fakeTracker() {
  let n = 0;
  const made = [];
  return { made, name: 'fake', create: async ({ title, body, parent, blockers }) => {
    const t = { id: `N-${++n}`, title, body, parent, blockers, job: 'build', outcome: parent };
    made.push(t);
    return t;
  } };
}

async function drive(c, db, id, until, max = 12) {
  for (let i = 0; i < max && !until(db.ticket(id)); i++) { await c.tick(); await c.settle(); }
}

test('a parent with open children is not ready; once they settle it is', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'C1', source: 's', parent: 'G', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'C2', source: 's', parent: 'G', job: 'build', intent: 'closed' });
  assert.equal(isReady(db, db.ticket('G')), false);
  db.setIntent('C1', 'cancelled');
  assert.equal(isReady(db, db.ticket('G')), true);
});

test('a goal is reviewed, writes its tickets in dependency order, they build, and a second review closes it', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  const order = [];
  let reviews = 0;
  const agent = { run: async ({ ticket, step }) => {
    if (step.id === 'make') { order.push(ticket.id); return { status: 'done', result: 'built' }; }
    reviews++;
    if (reviews === 1) return { status: 'done', result: 'two pieces', verdict: 'more',
      tickets: [{ title: 'Draft the looks' }, { title: 'Redo every drawing', blockedBy: ['#1'] }] };
    return { status: 'done', result: 'every line met', verdict: 'met' };
  } };
  const adapters = { agent, tracker };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship the game', job: 'review', intent: 'open' });
  await drive(c, db, 'G', t => t.stage === 'done');
  assert.equal(db.ticket('G').stage, 'done');
  assert.equal(reviews, 2);
  assert.deepEqual(tracker.made.map(t => [t.id, t.blockers]), [['N-1', []], ['N-2', ['N-1']]]);
  assert.deepEqual(order, ['N-1', 'N-2']);
});

test('an open outcome keeps writing rounds until its review says met', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  let reviews = 0;
  const agent = { run: async ({ step }) => {
    if (step.id === 'make') return { status: 'done', result: 'built' };
    reviews++;
    return reviews < 4 ? { status: 'done', result: `round ${reviews}`, verdict: 'more', tickets: [{ title: `Try ${reviews}` }] }
      : { status: 'done', result: '100 reached', verdict: 'met' };
  } };
  const adapters = { agent, tracker };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  await drive(c, db, 'G', t => t.stage === 'done', 20);
  assert.equal(db.ticket('G').stage, 'done');
  assert.equal(tracker.made.length, 3);
});

test('a review that asks puts the question on the outcome; the answer starts the next review', async () => {
  const db = open(':memory:');
  let reviews = 0;
  const agent = { run: async () => {
    reviews++;
    return reviews === 1 ? { status: 'done', result: 'needs a call', verdict: 'ask', question: { suggestion: 'Easier', evidence: 'a test', text: 'Easier or keep it?', choices: ['Easier', 'Keep it'] } }
      : { status: 'done', result: 'met', verdict: 'met' };
  } };
  const adapters = { agent, tracker: fakeTracker() };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 1, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('G').stage, 'waiting');
  assert.equal(db.entries('G', 'question')[0].body.text, 'Easier or keep it?');
  await c.tick(); await c.settle();
  assert.equal(reviews, 1);
  await takeNote(db, 'G', { id: 'n1', text: 'Easier' });
  await drive(c, db, 'G', t => t.stage === 'done');
  assert.equal(db.ticket('G').stage, 'done');
  assert.equal(reviews, 2);
});

// Changed on purpose (owner, 2026-12-09): the review no longer fails and stops the outcome. With a Done-when line not met it files one ticket
// for that line (tests/review-trigger.test.mjs); with no line open it asks the owner. Either way it never loops on nothing: the review
// runs once, and the owner's answer is what starts the next one.
test('a review that wants more but writes no ticket and has no open line asks the owner once, so it never loops on nothing', async () => {
  const db = open(':memory:');
  let reviews = 0;
  const agent = { run: async () => { reviews++; return { status: 'done', result: 'hmm', verdict: 'more', tickets: [] }; } };
  const adapters = { agent, tracker: fakeTracker() };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 1, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  await c.tick(); await c.settle();
  await c.tick(); await c.settle();
  assert.equal(reviews, 1);
  assert.ok(db.openQuestion('G'));
  assert.equal(db.ticket('G').stage, 'waiting');
});

test('outcome.apply run twice for one run makes each ticket once', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  const { code } = builtins({ tracker });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  const ctx = { db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'more', tickets: [{ title: 'A' }, { title: 'B', blockedBy: ['#1'] }] } } };
  await code['outcome.apply'](ctx);
  await code['outcome.apply'](ctx);
  assert.equal(tracker.made.length, 2);
});

test('Linear: a parent gets parentJob, and create makes an issue under its parent with its blockers', async () => {
  const calls = [];
  const node = { id: 'uuid-new', identifier: 'T-9', title: 'A', description: 'b', sortOrder: 1, updatedAt: '2026-12-01T00:00:00.000Z',
    state: { name: 'Todo', type: 'unstarted' }, parent: { identifier: 'T-1' }, project: null, labels: { nodes: [] }, children: { nodes: [] },
    inverseRelations: { nodes: [{ type: 'blocks', issue: { identifier: 'T-2' } }] } };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    let data;
    if (/teams\(/.test(body.query)) data = { teams: { nodes: [{ id: 'team-uuid' }] } };
    else if (/workflowStates/.test(body.query)) data = { workflowStates: { nodes: [{ id: 'st-todo', name: 'Todo', type: 'unstarted' }] } };
    else if (/issueCreate/.test(body.query)) data = { issueCreate: { issue: { id: 'uuid-new', identifier: 'T-9' } } };
    else if (/issueRelationCreate/.test(body.query)) data = { issueRelationCreate: { success: true } };
    else if (/issue\(id/.test(body.query)) data = { issue: body.variables.id === 'T-9' ? node : { id: `uuid-${body.variables.id}` } };
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, parentJob: 'review', outcomeFrom: 'parent' });
  assert.equal(t.toTicket({ ...node, identifier: 'T-1', parent: null, children: { nodes: [{ id: 'x' }] }, inverseRelations: { nodes: [] } }).job, 'review');
  const made = await t.create({ title: 'A', body: 'b', parent: 'T-1', blockers: ['T-2'], key: 'child:T-1:1' }); // the engine's one caller always sends a key
  assert.deepEqual([made.id, made.parent, made.blockers, made.job, made.outcome], ['T-9', 'T-1', ['T-2'], 'build', 'T-1']);
  const create = calls.find(c => /issueCreate/.test(c.query));
  const { id, ...input } = create.variables.input;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(input, { teamId: 'team-uuid', title: 'A', stateId: 'st-todo', description: 'b', parentId: 'uuid-T-1' });
  const rel = calls.find(c => /issueRelationCreate/.test(c.query));
  assert.deepEqual({ a: rel.variables.a, b: rel.variables.b }, { a: 'uuid-T-2', b: 'uuid-new' });
});

test('each engine fault is one keyed alarm that counts up, and the outcome review reads it', async () => {
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 'local', title: 'Goal', intent: 'open' });
  db.upsertTicket({ id: 'G-1-1', source: 'local', parent: 'G-1', outcome: 'G-1', title: 'Child', intent: 'open' });
  db.upsertTicket({ id: 'X-1', source: 'local', title: 'Held', blockers: ['G-1'], intent: 'open' });
  db.setIntent('G-1-1', 'closed');
  const { closeOutcome } = await import('../src/outcomes.mjs');
  const tracker = { tick: async () => { throw new Error('tracker down'); } };
  db.raw.prepare(`INSERT INTO lines (outcome, line, text, state, run) VALUES ('G-1', 2, 'Works', 'met', 'G-1#1')`).run();
  const { tickMet } = await import('../src/outcomes.mjs');
  await tickMet(db, db.ticket('G-1'), { tracker });
  await tickMet(db, db.ticket('G-1'), { tracker });
  const alarms = db.alarms();
  assert.equal(alarms.length, 1, 'one record for one fault key');
  assert.equal(alarms[0].count, 2, 'a repeat counts up');
  assert.equal(alarms[0].ticket, 'G-1');
  assert.match(alarms[0].text, /tracker down/);
  const { code } = builtins({});
  const read = code['outcome.children']({ db, ticket: db.ticket('G-1') });
  assert.equal(read.find(c => c.kind === 'outcome').alarms[0].count, 2, 'the review reads the alarms of the outcome');
});

test('the question shape in the shipped review index is accepted by outcome.apply', async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('../template/index/review.md', import.meta.url), 'utf8');
  const m = text.match(/"question":(\{[^}]*\})/);
  assert.ok(m, 'the shipped index shows a question shape');
  const question = JSON.parse(m[1]);
  const db = open(':memory:');
  const { code } = builtins({ tracker: fakeTracker() });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  const ctx = { db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'ask', result: 'r', question } } };
  await code['outcome.apply'](ctx);
  assert.equal(db.entries('G', 'question').length, 1);
});

test('a tick or release that fails then succeeds on a retry clears its alarm', async () => {
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 'local', title: 'Goal', intent: 'open' });
  db.upsertTicket({ id: 'G-1-1', source: 'local', parent: 'G-1', outcome: 'G-1', title: 'Child', intent: 'open' });
  db.upsertTicket({ id: 'X-1', source: 'local', title: 'Held', blockers: ['G-1'], intent: 'open' });
  db.setIntent('G-1-1', 'closed');
  db.raw.prepare(`INSERT INTO lines (outcome, line, text, state, run) VALUES ('G-1', 2, 'Works', 'met', 'G-1#1')`).run();
  const { tickMet } = await import('../src/outcomes.mjs');
  let down = true;
  const tracker = {
    tick: async () => { if (down) throw new Error('rate limited'); } };
  await tickMet(db, db.ticket('G-1'), { tracker });
  assert.deepEqual(db.alarms().map(a => a.key).sort(), ['tick:G-1:2']);
  down = false;
  await tickMet(db, db.ticket('G-1'), { tracker });
  assert.deepEqual(db.alarms(), [], 'a recovered fault is not an open alarm');
});

test('an outcome review runs for an outcome with no repository of its own, though the repositories are known', async () => {
  const db = open(':memory:');
  let reviews = 0;
  const agent = { run: async () => { reviews++; return { status: 'done', result: 'met', verdict: 'met' }; } };
  const githubFor = t => { throw new Error(`ticket ${t?.id} has no known repo (${t?.repo ?? 'none'})`); };
  const adapters = { agent, tracker: fakeTracker(), githubFor };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  await drive(c, db, 'G', t => t.stage === 'done');
  assert.equal(reviews, 1);
  assert.equal(db.ticket('G').stage, 'done');
});

test('the routed agent runs a ticket with no repository in a plain folder, and a named repository still needs its entry', async () => {
  const { routedAgent } = await import('../src/engine.mjs');
  let cwd;
  const run = async (cmd, args, opts) => { cwd = opts.cwd; return 'RESULT: {"status":"done","result":"done"}'; };
  const agent = routedAgent({}, { run, output: 'text', cwd: '/tmp' });
  const out = await agent.run({ index: 'i.md', ticket: { id: 'G' }, outputs: {} });
  assert.equal(out.result, 'done');
  assert.equal(cwd, '/tmp');
  await assert.rejects(() => agent.run({ index: 'i.md', ticket: { id: 'T', repo: 'nope' }, outputs: {} }), /no repo nope/);
});

test('closing an outcome keeps the blocks it holds on other tickets: the tracker link stays and is not removed', async () => {
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 'local', title: 'Goal', intent: 'open' });
  db.upsertTicket({ id: 'G-1-1', source: 'local', parent: 'G-1', outcome: 'G-1', title: 'Child', intent: 'open' });
  db.upsertTicket({ id: 'X-1', source: 'local', title: 'Held', blockers: ['G-1'], intent: 'open' });
  db.setIntent('G-1-1', 'closed');
  const { closeOutcome } = await import('../src/outcomes.mjs');
  const calls = [];
  const tracker = { unblock: async (...a) => { calls.push(a); } };
  const r = await closeOutcome(db, db.ticket('G-1'), { tracker });
  assert.deepEqual(calls, [], 'no relation is removed on the tracker');
  assert.deepEqual(r.released, [['G-1', 'X-1']]);
  assert.deepEqual(db.ticket('X-1').blockers, ['G-1'], 'the ticket still lists its blocker');
});

test('the done report of an outcome whose repository the engine no longer lists runs in the plain folder; a build there fails with its own cause code', async () => {
  const { routedAgent } = await import('../src/engine.mjs');
  let cwd;
  const run = async (cmd, args, opts) => { cwd = opts.cwd; return 'RESULT: {"status":"done","result":"done"}'; };
  const agent = routedAgent({}, { run, output: 'text', cwd: '/tmp' });
  const out = await agent.run({ index: 'i.md', runbook: { id: 'report' }, ticket: { id: 'G', repo: 'retired-repo' }, outputs: {} });
  assert.equal(out.result, 'done');
  assert.equal(cwd, '/tmp');
  const e = await agent.run({ index: 'i.md', runbook: { id: 'build' }, ticket: { id: 'G', repo: 'retired-repo' }, outputs: {} }).then(() => null, x => x);
  assert.match(e.message, /no repo retired-repo in adapters.repos/);
  assert.equal(e.faultCause, 'unknown-repo');
});
