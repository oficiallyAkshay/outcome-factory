// Outcome readiness: an outcome's children are typed, work or gate. Only work children hold the review; a gate
// (a closing ticket, a round review) closes with its outcome. Every outcome is reviewable, however it was made.
// When the review says met, the gates close and the blocks the outcome holds on other outcomes are released.
// Review rounds have a cap: at the cap the outcome asks its owner instead of writing more work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { isReady, plan, explain } from '../src/router.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { takeNote } from '../src/questions.mjs';
import { fromLinear } from '../src/intake.mjs';
import { createOutcome, REVIEW_JOB } from '../src/outcomes.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { local, addGoal } from '../adapters/tracker/local.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] };
const LANES = [{ id: 'l', outcomes: [], min: 1, max: 2, rank: 1 }];
const capped = rounds => ({ ...REVIEW, steps: REVIEW.steps.map(s => (s.id === 'apply' ? { ...s, with: { rounds } } : s)) });

// A tracker that makes tickets in memory and records each released block.
function fakeTracker() {
  let n = 0;
  const made = [], released = [];
  return { made, released, name: 'fake',
    create: async ({ title, body, parent, blockers, kind }) => {
      const t = { id: `N-${++n}`, title, body, parent, blockers, job: 'build', outcome: parent, stage: 'new', ...(kind ? { kind } : {}) };
      made.push(t);
      return t;
    },
    unblock: async (blocker, blocked) => { released.push([blocker, blocked]); } };
}

async function drive(c, db, id, until, max = 12) {
  for (let i = 0; i < max && !until(db.ticket(id)); i++) { await c.tick(); await c.settle(); }
}

const engine = (db, adapters, runbooks = { review: REVIEW, build: BUILD }) => {
  const { code, waits } = builtins(adapters);
  return createController(db, { lanes: LANES, slots: 2, runbooks, code, waits, adapters });
};

// A Linear issue as the GraphQL pull returns it.
const issue = (id, extra = {}) => ({ id: `uuid-${id}`, identifier: id, title: `Issue ${id}`, description: null, sortOrder: 0,
  updatedAt: '2026-12-01T00:00:00.000Z', state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null,
  labels: { nodes: [] }, children: { nodes: [] }, inverseRelations: { nodes: [] }, ...extra });

test('a gate child never holds its outcome review', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  db.upsertTicket({ id: 'W', source: 's', parent: 'G', job: 'build', stage: 'done' });
  db.upsertTicket({ id: 'X', source: 's', parent: 'G', job: null, kind: 'gate', stage: 'new' });
  assert.equal(isReady(db, db.ticket('G')), true);
  assert.deepEqual(plan(db, LANES, 2).map(p => p.ticket.id), ['G']);
});

test('an outcome review waits while a work child is open, and starts when its work children are done or stopped', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  db.upsertTicket({ id: 'W1', source: 's', parent: 'G', job: 'build', stage: 'running' });
  db.upsertTicket({ id: 'W2', source: 's', parent: 'G', job: 'build', stage: 'done' });
  db.upsertTicket({ id: 'X', source: 's', parent: 'G', kind: 'gate', stage: 'new' });
  assert.equal(isReady(db, db.ticket('G')), false);
  assert.equal(explain(db, 'G', LANES, 2), 'waits for 1 open child ticket');
  db.setStage('W1', 'stopped');
  assert.equal(isReady(db, db.ticket('G')), true);
});

test('a gate child never runs', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'new' });
  db.upsertTicket({ id: 'X', source: 's', parent: 'G', job: 'build', kind: 'gate', stage: 'ready' });
  assert.equal(isReady(db, db.ticket('X')), false);
  assert.match(explain(db, 'X', LANES, 2), /gate/);
});

test('a ticket is work unless it says gate', () => {
  const db = open(':memory:');
  assert.equal(db.upsertTicket({ id: 'W', source: 's' }).kind, 'work');
  assert.equal(db.upsertTicket({ id: 'X', source: 's', kind: 'gate' }).kind, 'gate');
  assert.equal(db.upsertTicket({ id: 'X', source: 's', title: 'renamed' }).kind, 'gate');
  assert.throws(() => db.upsertTicket({ id: 'Y', source: 's', kind: 'other' }), /invalid ticket/);
});

test('a database from before ticket kinds migrates in place and keeps its rows as work', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'of-kind-')), 'work.db');
  const db = open(file);
  db.close();
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`ALTER TABLE lines DROP COLUMN detail; ALTER TABLE tickets DROP COLUMN line; DROP TRIGGER tickets_intent_known; DROP TRIGGER tickets_intent_known_update; DROP TRIGGER IF EXISTS runs_state_known; DROP TRIGGER IF EXISTS runs_state_known_update; DROP TRIGGER IF EXISTS steps_state_known; DROP TRIGGER IF EXISTS steps_state_known_update; DROP TRIGGER IF EXISTS entries_kind_known; DROP TRIGGER IF EXISTS entries_decision_kept; DROP TRIGGER IF EXISTS entries_decision_never_deleted; ALTER TABLE runs DROP COLUMN job_pid; ALTER TABLE runs DROP COLUMN job_started; DROP TRIGGER lessons_change_insert; DROP TRIGGER lessons_change_update; DROP INDEX lessons_change; ALTER TABLE lessons DROP COLUMN change; ALTER TABLE runs DROP COLUMN end_reason; ALTER TABLE tickets DROP COLUMN kind; ALTER TABLE tickets DROP COLUMN intent; ALTER TABLE tickets DROP COLUMN opened; DROP TRIGGER tickets_change_insert; DROP TRIGGER tickets_change_update; DROP TRIGGER runs_change_insert; DROP TRIGGER runs_change_update; DROP INDEX tickets_change; DROP INDEX runs_change; ALTER TABLE tickets DROP COLUMN change; ALTER TABLE runs DROP COLUMN change; ALTER TABLE tickets DROP COLUMN seen; ALTER TABLE tickets DROP COLUMN priority; ALTER TABLE runs DROP COLUMN ci_minutes; ALTER TABLE runs DROP COLUMN ci_cost; DROP TABLE run_inputs; ALTER TABLE runs DROP COLUMN model; ALTER TABLE runs DROP COLUMN account; ALTER TABLE runs DROP COLUMN cost; ALTER TABLE runs DROP COLUMN tokens; ALTER TABLE runs DROP COLUMN repo_commit; ALTER TABLE outcomes ADD COLUMN wave INTEGER NOT NULL DEFAULT 1; DROP TRIGGER steps_run_open; DROP TRIGGER steps_done_final; DROP TRIGGER steps_run_open_update; DROP TRIGGER steps_change_insert; DROP TRIGGER steps_change_update; DROP INDEX steps_change; ALTER TABLE steps DROP COLUMN change; DROP TRIGGER entries_change_insert; DROP TRIGGER entries_change_update; DROP INDEX entries_change; ALTER TABLE entries DROP COLUMN change; DROP TRIGGER outcomes_change_insert; DROP TRIGGER outcomes_change_update; DROP INDEX outcomes_change; ALTER TABLE outcomes DROP COLUMN change; DROP TRIGGER lines_change_insert; DROP TRIGGER lines_change_update; DROP INDEX lines_change; ALTER TABLE lines DROP COLUMN change; DROP TRIGGER alarms_change_insert; DROP TRIGGER alarms_change_update; DROP INDEX alarms_change; ALTER TABLE alarms DROP COLUMN change; ALTER TABLE runs DROP COLUMN epoch; ALTER TABLE runs DROP COLUMN runbook_hash; ALTER TABLE events DROP COLUMN attempts; ALTER TABLE events DROP COLUMN retry_at; DROP TABLE account_usage; DROP TABLE account_state; UPDATE meta SET value='7' WHERE key='version';
    INSERT INTO tickets (id, source, title, parent, stage, job, updated) VALUES ('A', 's', 'kept', NULL, 'ready', 'build', 1);`);
  raw.close();
  const again = open(file);
  assert.equal(again.ticket('A').title, 'kept');
  assert.equal(again.ticket('A').kind, 'work');
  again.close();
});

test('Linear: no gate rule by default, so every child is work', () => {
  const t = linear({ apiKey: 'k', team: 'T' });
  const c = t.toTicket(issue('T-2', { title: 'Close: the outcome', parent: { identifier: 'T-1' } }));
  assert.equal(c.kind ?? 'work', 'work');
  assert.equal(c.job, 'build');
});

test('Linear: a gate title or gate label rule makes a child a gate, and a gate gets no job', () => {
  const t = linear({ apiKey: 'k', team: 'T', gateTitles: ['^Wrap up'], gateLabels: ['round-review'] });
  const byTitle = t.toTicket(issue('T-2', { title: 'Wrap up the outcome', parent: { identifier: 'T-1' } }));
  const byLabel = t.toTicket(issue('T-3', { labels: { nodes: [{ name: 'round-review' }] }, parent: { identifier: 'T-1' } }));
  const work = t.toTicket(issue('T-4', { parent: { identifier: 'T-1' } }));
  assert.deepEqual([byTitle.kind, byTitle.job], ['gate', null]);
  assert.deepEqual([byLabel.kind, byLabel.job], ['gate', null]);
  assert.deepEqual([work.kind, work.job], ['work', 'build']);
});

test('Linear: a parent runs the review job by default', () => {
  const t = linear({ apiKey: 'k', team: 'T' });
  assert.equal(t.toTicket(issue('T-1', { children: { nodes: [{ id: 'x' }] } })).job, REVIEW_JOB);
});

test('a Linear webhook keeps a known parent on its review job', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'review', stage: 'new' });
  db.upsertTicket({ id: 'T-2', source: 'linear', parent: 'T-1', job: 'build', stage: 'new' });
  const ev = fromLinear({ type: 'Issue', action: 'update', data: { id: 'uuid-T-1', identifier: 'T-1', title: 'Outcome', updatedAt: '2026-12-02T00:00:00.000Z',
    state: { name: 'Todo', type: 'unstarted' }, team: { key: 'T' }, labels: [] } }, { db });
  assert.equal(ev.payload.job, REVIEW_JOB);
});

test('the local board files a gate child when asked or when its title matches a gate rule', async () => {
  const db = open(':memory:');
  addGoal(db, { text: 'An outcome' });
  const t = local({ db, gateTitles: ['^Wrap up'] });
  assert.equal((await t.create({ title: 'Build it', parent: 'G-1' })).kind, 'work');
  assert.equal((await t.create({ title: 'Wrap up G-1', parent: 'G-1' })).kind, 'gate');
  assert.equal((await t.create({ title: 'Round check', parent: 'G-1', kind: 'gate' })).kind, 'gate');
});

test('one create verb makes every outcome reviewable', () => {
  const db = open(':memory:');
  const o = createOutcome(db, { id: 'O-1', source: 'ui', title: 'An outcome', job: null, stage: 'new' });
  assert.deepEqual([o.job, o.kind, o.parent, o.stage], [REVIEW_JOB, 'work', null, 'ready']);
  assert.equal(addGoal(db, { text: 'A typed goal' }).job, REVIEW_JOB);
});

test('the create verb keeps the stage of an outcome it updates', () => {
  const db = open(':memory:');
  createOutcome(db, { id: 'O-1', source: 'ui', title: 'An outcome' });
  db.setStage('O-1', 'done');
  assert.equal(createOutcome(db, { id: 'O-1', source: 'ui', title: 'Renamed' }).stage, 'done');
});

test('an outcome made in the app with no job, or a job with no runbook, runs the review', async () => {
  const db = open(':memory:');
  const c = engine(db, { tracker: fakeTracker(), agent: { run: async () => ({ status: 'done', result: 'met', verdict: 'met' }) } });
  db.addEvent({ key: 'ui:1', source: 'ui', type: 'ticket.upsert', ticket: 'O-1', payload: { id: 'O-1', title: 'One', stage: 'new', job: null } });
  db.addEvent({ key: 'ui:2', source: 'ui', type: 'ticket.upsert', ticket: 'O-2', payload: { id: 'O-2', title: 'Two', stage: 'new', job: 'kept-true' } });
  db.addEvent({ key: 'ui:3', source: 'ui', type: 'ticket.upsert', ticket: 'O-2-1', payload: { id: 'O-2-1', title: 'Child', parent: 'O-2', job: 'build' } });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('O-1').job, REVIEW_JOB);
  assert.equal(db.ticket('O-2').job, REVIEW_JOB);
  assert.equal(db.ticket('O-2-1').job, 'build');
  assert.equal(db.ticket('O-1').stage, 'done');
});

test('when the review says met, the outcome is done and its gate children are closed', async () => {
  const db = open(':memory:');
  const c = engine(db, { tracker: fakeTracker(), agent: { run: async () => ({ status: 'done', result: 'every line met', verdict: 'met' }) } });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  db.upsertTicket({ id: 'W', source: 's', parent: 'G', job: 'build', stage: 'done' });
  db.upsertTicket({ id: 'X', source: 's', parent: 'G', kind: 'gate', stage: 'new' });
  await drive(c, db, 'G', t => t.stage === 'done');
  assert.equal(db.ticket('G').stage, 'done');
  assert.equal(db.ticket('X').stage, 'done');
  assert.equal(db.ticket('W').stage, 'done');
});

test('when the review says met, the blocks the outcome holds on other outcomes are released', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  const c = engine(db, { tracker, agent: { run: async () => ({ status: 'done', result: 'met', verdict: 'met' }) } });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  db.upsertTicket({ id: 'X', source: 's', parent: 'G', kind: 'gate', stage: 'new' });
  db.upsertTicket({ id: 'H', source: 's', job: 'review', stage: 'new', blockers: ['G'] });
  db.upsertTicket({ id: 'H-1', source: 's', parent: 'H', job: 'build', stage: 'new', blockers: ['X'] });
  await drive(c, db, 'G', t => t.stage === 'done');
  assert.deepEqual(tracker.released.sort(), [['G', 'H'], ['X', 'H-1']]);
  await c.tick(); await c.settle();
  assert.equal(tracker.released.length, 2); // released once
});

test('the local board releases a block by taking the blocker off the blocked ticket', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'H', source: 'local', blockers: ['G', 'K'] });
  await local({ db }).unblock('G', 'H');
  assert.deepEqual(db.ticket('H').blockers, ['K']);
});

test('Linear: releasing a block deletes the blocks relation between the two issues', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const data = /issueRelationDelete/.test(body.query) ? { issueRelationDelete: { success: true } }
      : { issue: { relations: { nodes: [{ id: 'rel-1', type: 'blocks', relatedIssue: { identifier: 'T-9' } }, { id: 'rel-2', type: 'blocks', relatedIssue: { identifier: 'T-8' } }] } } };
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  await linear({ apiKey: 'k', team: 'T', fetchImpl }).unblock('T-1', 'T-9');
  assert.deepEqual(calls.filter(c => /issueRelationDelete/.test(c.query)).map(c => c.variables.id), ['rel-1']);
});

test('at the review round cap the outcome asks its owner instead of writing more work', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  let reviews = 0;
  const agent = { run: async ({ step }) => {
    if (step.id === 'make') return { status: 'done', result: 'built' };
    reviews++;
    return { status: 'done', result: `round ${reviews}`, verdict: 'more', tickets: [{ title: `Try ${reviews}` }] };
  } };
  const c = engine(db, { agent, tracker }, { review: capped(2), build: BUILD });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  await drive(c, db, 'G', t => t.stage === 'waiting', 20);
  assert.equal(tracker.made.length, 2);
  assert.equal(reviews, 3);
  assert.equal(db.ticket('G').stage, 'waiting');
  assert.match(db.entries('G', 'question').at(-1).body.text, /2 review rounds/);
});

test('the review round cap is 3 by default', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  const agent = { run: async ({ step }) => (step.id === 'make' ? { status: 'done', result: 'built' }
    : { status: 'done', result: 'more', verdict: 'more', tickets: [{ title: 'Again' }] }) };
  const c = engine(db, { agent, tracker });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  await drive(c, db, 'G', t => t.stage === 'waiting', 30);
  assert.equal(tracker.made.length, 3);
  assert.equal(db.ticket('G').stage, 'waiting');
});

test('an answer to the round cap question lets the review write the next rounds', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  const agent = { run: async ({ step }) => (step.id === 'make' ? { status: 'done', result: 'built' }
    : { status: 'done', result: 'more', verdict: 'more', tickets: [{ title: 'Again' }] }) };
  const c = engine(db, { agent, tracker }, { review: capped(1), build: BUILD });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  await drive(c, db, 'G', t => t.stage === 'waiting', 20);
  assert.equal(tracker.made.length, 1);
  await takeNote(db, 'G', { id: 'n1', text: 'Go on' });
  await drive(c, db, 'G', t => t.stage === 'waiting' && db.entries('G', 'question').length === 2, 20);
  assert.equal(tracker.made.length, 2);
  assert.equal(db.entries('G', 'question').length, 2);
});

test('a typed Stop at the round cap writes no more work', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  const agent = { run: async ({ step }) => (step.id === 'make' ? { status: 'done', result: 'built' }
    : { status: 'done', result: 'more', verdict: 'more', tickets: [{ title: 'Again' }] }) };
  const c = engine(db, { agent, tracker }, { review: capped(1), build: BUILD });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  await drive(c, db, 'G', t => t.stage === 'waiting', 20);
  assert.equal(tracker.made.length, 1);
  await takeNote(db, 'G', { id: 'n1', text: 'Stop, that is enough' });
  assert.equal(db.entries('G', 'answer').at(-1).body.choice, 'Stop');
  for (let i = 0; i < 12; i++) { await c.tick(); await c.settle(); }
  assert.equal(tracker.made.length, 1);
});

test('a typed Stop at the round cap ends the review: no new review run starts on later ticks', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  const agent = { run: async ({ step }) => (step.id === 'make' ? { status: 'done', result: 'built' }
    : { status: 'done', result: 'more', verdict: 'more', tickets: [{ title: 'Again' }] }) };
  const c = engine(db, { agent, tracker }, { review: capped(1), build: BUILD });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', stage: 'ready' });
  await drive(c, db, 'G', t => t.stage === 'waiting', 20);
  await takeNote(db, 'G', { id: 'n1', text: 'Stop, that is enough' });
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  const runs = () => db.raw.prepare("SELECT COUNT(*) n FROM runs WHERE ticket='G'").get().n;
  const before = runs();
  for (let i = 0; i < 12; i++) { await c.tick(); await c.settle(); }
  assert.equal(runs(), before);
  assert.notEqual(db.ticket('G').stage, 'ready');
});

test('the configured parent job names the outcome job on every path: app head, typed goal, filed child', async () => {
  const db = open(':memory:');
  const tracker = { ...fakeTracker(), parentJob: 'verify', defaultJob: 'make' };
  const c = engine(db, { tracker, agent: { run: async () => ({ status: 'done', result: 'met', verdict: 'met' }) } }, { verify: REVIEW, make: BUILD });
  db.addEvent({ key: 'ui:pj', source: 'ui', type: 'ticket.upsert', ticket: 'O-9', payload: { id: 'O-9', title: 'Nine', stage: 'new', job: null } });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('O-9').job, 'verify');
  assert.equal(addGoal(db, { text: 'A typed goal' }, { job: 'verify' }).job, 'verify');
  db.upsertTicket({ id: 'G-5', source: 'local', job: 'verify', stage: 'running' });
  assert.equal((await local({ db, defaultJob: 'make' }).create({ title: 'Work', parent: 'G-5' })).job, 'make');
});
