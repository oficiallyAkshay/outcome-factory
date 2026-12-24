import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { check, SCHEMAS } from '../src/schema.mjs';
import { plan } from '../src/router.mjs';
import { isReady } from './fixtures/router-view.mjs';
import { runJob } from '../src/runner.mjs';
import { ask, takeNote } from '../src/questions.mjs';
import { createController } from '../src/controller.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const fresh = () => open(':memory:', { now: clock() });
const T = (id, o = {}) => ({ id, source: 'test', job: 'build', outcome: 'a', ...o });

test('schema check refuses a ticket without a source', () => {
  assert.ok(check(SCHEMAS.ticket, { id: 'x' }).some(e => e.includes('source')));
  assert.deepEqual(check(SCHEMAS.ticket, T('x')), []);
});

test('a retried write changes nothing', () => {
  const db = fresh();
  assert.equal(db.addEvent({ key: 'e1', source: 's', type: 't' }), true);
  assert.equal(db.addEvent({ key: 'e1', source: 's', type: 't' }), false);
  db.upsertTicket(T('a')); db.upsertTicket(T('a'));
  assert.equal(db.tickets().length, 1);
});

test('a ticket with an open blocker is not ready', () => {
  const db = fresh();
  db.upsertTicket(T('b'));
  db.upsertTicket(T('a', { blockers: ['b'] }));
  assert.equal(isReady(db, db.ticket('a')), false);
  db.setIntent('b', 'closed');
  assert.equal(isReady(db, db.ticket('a')), true);
});

test('a finished step never runs again', async () => {
  const db = fresh();
  let calls = 0;
  const runbook = { id: 'build', steps: [{ id: 'one', kind: 'code', run: 'one' }, { id: 'gate', kind: 'wait', until: 'gate' }, { id: 'two', kind: 'code', run: 'two' }] };
  let open = false;
  const opts = { run: 'r1', runbook, ticket: T('a'), code: { one: () => ++calls, two: () => 'ok' }, waits: { gate: () => open } };
  assert.equal((await runJob(db, opts)).state, 'waiting');
  open = true;
  const res = await runJob(db, opts);
  assert.equal(res.state, 'done');
  assert.equal(calls, 1);
  assert.equal(res.outputs.two, 'ok');
});

test('a step retries, then fails with its error', async () => {
  const db = fresh();
  let n = 0;
  const runbook = { id: 'x', steps: [{ id: 's', kind: 'code', run: 'boom', retries: 2 }] };
  const res = await runJob(db, { run: 'r', runbook, ticket: T('a'), code: { boom: () => { n++; throw new Error('bad'); } } });
  assert.equal(res.state, 'failed');
  assert.equal(n, 3);
});

test('a workflow step runs another runbook', async () => {
  const db = fresh();
  const runbooks = { child: { id: 'child', steps: [{ id: 'c', kind: 'code', run: 'c' }] } };
  const runbook = { id: 'p', steps: [{ id: 'w', kind: 'workflow', workflow: 'child' }] };
  const res = await runJob(db, { run: 'r', runbook, runbooks, ticket: T('a'), code: { c: () => 7 } });
  assert.deepEqual(res.outputs.w, { c: 7 });
});

test('a runbook that occurs twice in one run runs both times: a step id is scoped to its place in the run', async () => {
  const db = fresh();
  const runbooks = { build: { id: 'build', steps: [{ id: 'c', kind: 'code', run: 'c' }] }, review: { id: 'review', steps: [{ id: 'r', kind: 'code', run: 'r' }] } };
  const runbook = { id: 'wf', steps: ['build', 'review', 'build'].map((w, i) => ({ id: `${i + 1}-${w}`, kind: 'workflow', workflow: w })) };
  let n = 0;
  const res = await runJob(db, { run: 'r', runbook, runbooks, ticket: T('a'), code: { c: () => ++n, r: () => 'ok' } });
  assert.equal(res.state, 'done');
  assert.equal(n, 2);
  assert.deepEqual(res.outputs['3-build'], { c: 2 });
});

test('questions run over many rounds; a follow-up question keeps it open', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  ask(db, 'a', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Which name?', choices: ['x', 'y'] });
  const interpret = async n => (n.text.endsWith('?') ? { kind: 'question', text: n.text } : { kind: 'answer', text: n.text });
  const r1 = await takeNote(db, 'a', { id: 'n1', text: 'what does x mean?' }, { interpret });
  assert.equal(r1.followUp, true);
  assert.equal(db.ticket('a').stage, 'waiting');
  assert.equal(ask(db, 'a', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'x is short. Which name?' }), 1); // one open question at a time
  const r2 = await takeNote(db, 'a', { id: 'n2', text: 'neither, use z' }, { interpret });
  assert.equal(r2.round, 1);
  assert.equal(db.ticket('a').stage, 'ready');
  assert.equal(ask(db, 'a', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Ship it?' }), 2);
  const r3 = await takeNote(db, 'a', { id: 'n3', text: 'yes' }, { interpret });
  assert.equal(r3.round, 2);
});

test('the controller runs a ticket from event to done', async () => {
  const db = fresh();
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }, { id: 'merge', kind: 'code', run: 'merge' }] } };
  const done = [];
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 2 }], slots: 2, runbooks, code: { make: () => done.push('make'), merge: () => done.push('merge') } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: T('a') });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('a').stage, 'done');
  assert.deepEqual(done, ['make', 'merge']);
  assert.equal(await c.tick(), 0);
});

test('a job waiting on a question resumes after the answer', async () => {
  const db = fresh();
  const runbooks = { build: { id: 'build', steps: [{ id: 'ask', kind: 'code', run: 'ask' }, { id: 'w', kind: 'wait', until: 'answered' }, { id: 'go', kind: 'code', run: 'go' }] } };
  let went = 0;
  const c = createController(db, {
    lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks,
    code: { ask: ({ ticket }) => ask(db, ticket.id, { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'ok?' }), go: () => ++went },
    waits: { answered: ({ ticket }) => db.entries(ticket.id, 'answer').length > 0 },
  });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: T('a') });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('a').stage, 'waiting');
  await c.tick(); await c.settle();
  assert.equal(went, 0);
  db.addEvent({ key: 'e2', source: 'chat', type: 'note', ticket: 'a', payload: { text: 'yes' } });
  await c.tick(); await c.settle();
  await c.tick(); await c.settle(); // the note is read beside the tick; the answer wakes the next one
  assert.equal(went, 1);
  assert.equal(db.ticket('a').stage, 'done');
});
