// A stop sign is an outcome in the tracker's Backlog: it holds the outcome, every ticket under it and every card after it along
// the links; nothing runs, is read or is asked there, and no status of a held ticket changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { plan } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explain } from './fixtures/router-view.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { ask, repost } from '../src/questions.mjs';
import { unstick } from '../src/unstick.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clock = () => { let t = 1000; return () => ++t; };
const fresh = () => open(':memory:', { now: clock() });
const ALL = layoutOf([{ id: 'all', catchAll: true, slots: 5 }], 5, []);
const goal = (db, id, o = {}) => db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open', ...o });
const kid = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 'test', job: 'build', parent, outcome: parent, ...o });
const ids = picks => picks.map(p => p.ticket.id).sort();

// Outcome A (signed) -> B (its only ticket Done) -> C; D stands apart.
function chain(db) {
  goal(db, 'A'); kid(db, 'A-1', 'A');
  goal(db, 'B'); kid(db, 'B-1', 'B', { blockers: ['A-1'] });
  goal(db, 'C'); kid(db, 'C-1', 'C', { blockers: ['B-1'] });
  goal(db, 'D'); kid(db, 'D-1', 'D');
}

test('a signed outcome holds itself, every ticket under it and every card after it along the links, even past a Done card', () => {
  const db = fresh();
  chain(db);
  db.setIntent('A-1', 'closed'); db.setIntent('B-1', 'closed'); // A's and B's work is Done: both review, C-1 is free
  assert.deepEqual(ids(plan(db, ALL)), ['A', 'B', 'C-1', 'D-1']);
  db.upsertTicket({ id: 'A', source: 'test', intent: 'held', signed: true });
  assert.deepEqual(ids(plan(db, ALL)), ['D-1'], 'nothing at the sign or after it starts');
  assert.equal(explain(db, 'B', ALL), 'held: the stop sign on A');
  assert.equal(explain(db, 'C-1', ALL), 'held: the stop sign on A');
  assert.equal(explain(db, 'A', ALL), 'held: a stop sign is on it');
  assert.equal(db.ticket('B-1').stage, 'done', 'no status of a held ticket changes');
  db.upsertTicket({ id: 'A', source: 'test', intent: 'open', signed: false }); // a move out of Backlog lifts it
  assert.deepEqual(ids(plan(db, ALL)), ['A', 'B', 'C-1', 'D-1']);
});

test('another held state (Triage, any unmapped state) is no sign: work under it and after it is not held by it', () => {
  const db = fresh();
  chain(db);
  db.setIntent('B-1', 'closed');
  db.upsertTicket({ id: 'A', source: 'test', intent: 'held' }); // Triage: A itself waits, A-1 and the cards after it do not
  assert.deepEqual(ids(plan(db, ALL)), ['A-1', 'B', 'D-1']);
  db.setIntent('A-1', 'closed');
  assert.deepEqual(ids(plan(db, ALL)), ['B', 'C-1', 'D-1']);
});

test('Linear marks an outcome in Backlog signed; Triage, an unmapped state and a Backlog leaf are no sign', () => {
  const t = linear({ apiKey: 'k', team: 'T' });
  const issue = (state, kids = true) => ({ identifier: 'T-1', title: 'x', sortOrder: 0, state, parent: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, children: { nodes: kids ? [{ id: 'k' }] : [] } });
  const backlog = t.toTicket(issue({ name: 'Backlog', type: 'backlog' }));
  assert.equal(backlog.signed, true);
  assert.equal(backlog.intent, 'held');
  assert.equal(t.toTicket(issue({ name: 'Triage', type: 'triage' })).signed, false);
  assert.equal(t.toTicket(issue({ name: 'Waiting', type: 'custom' })).signed, false);
  assert.equal(t.toTicket(issue({ name: 'Backlog', type: 'backlog' }, false)).signed, false, 'a sign is on an outcome only');
  assert.equal(t.toTicket(issue({ name: 'Todo', type: 'unstarted' })).signed, false);
});

const STATES = [{ id: 's-todo', name: 'Todo', type: 'unstarted' }, { id: 's-prog', name: 'In Progress', type: 'started' }, { id: 's-done', name: 'Done', type: 'completed' }, { id: 's-back', name: 'Backlog', type: 'backlog' }];
// A fake Linear for the push: each issue's state, the workflow states, and the moves made.
function fakeLinear(states) {
  const moves = [], reads = [];
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    let data = {};
    if (/workflowStates/.test(b.query)) data = { workflowStates: { nodes: STATES } };
    else if (/state\{name type\}/.test(b.query) && !/issueUpdate/.test(b.query)) { // a whole issue read, as the push's read before and after a write
      const id = b.variables.id;
      reads.push(id);
      data = { issue: { id, identifier: id, title: id, sortOrder: 0, state: states[id] ?? { name: 'Todo', type: 'unstarted' }, parent: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, children: { nodes: [] }, attachments: { nodes: [] } } };
    }
    else if (/state\{name\}/.test(b.query)) data = { issue: { state: states[b.variables.id] ?? { name: 'Todo', type: 'unstarted' } } };
    else if (/issueUpdate/.test(b.query)) { moves.push([b.variables.i, b.variables.s]); states[b.variables.i] = STATES.find(x => x.id === b.variables.s); data = { issueUpdate: { success: true } }; }
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  return { fetchImpl, moves, reads };
}

test('the push reads the state before each status write and writes nothing over Backlog or a held ticket, except Done after a merge', async () => {
  const db = fresh();
  const BACK = { name: 'Backlog', type: 'backlog' };
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'review', intent: 'held', signed: true });
  db.upsertTicket({ id: 'T-2', source: 'linear', job: 'build', parent: 'T-1' }); // under the sign
  db.upsertTicket({ id: 'T-3', source: 'linear', job: 'build', intent: 'held' }); // in Backlog, not an outcome
  db.upsertTicket({ id: 'T-4', source: 'linear', job: 'build', parent: 'T-1' }); // its pull request merged behind the sign
  db.upsertTicket({ id: 'T-5', source: 'linear', job: 'build' }); // free
  const f = fakeLinear({ 'T-3': BACK, 'T-5': { name: 'Todo', type: 'unstarted' } });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, pushFrom: 'start' });
  for (const id of ['T-2', 'T-3', 'T-4', 'T-5']) { db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); db.refreshStage(id); }
  db.moveRun('T-4#1', ['running'], 'done'); db.refreshStage('T-4'); // its pull request merged: the run ends done
  await t.push(db);
  assert.deepEqual(f.moves.sort(), [['T-4', 's-done'], ['T-5', 's-prog']]);
  assert.ok(['T-2', 'T-3', 'T-4', 'T-5'].every(id => f.reads.includes(id)), 'the state is read before each write');
  assert.ok(db.kv('linear:owed:T-2') !== null && db.kv('linear:owed:T-3') !== null, 'a skipped write is owed');
  await t.push(db);
  assert.equal(f.moves.length, 2, 'still owed while the sign is on');
  db.upsertTicket({ id: 'T-1', source: 'linear', intent: 'open', signed: false });
  await t.push(db);
  assert.deepEqual(f.moves.slice(2), [['T-2', 's-prog']], 'the level check sets it once the sign is off; T-1 reads Todo already, so it is not written');
  assert.equal(db.kv('linear:owed:T-2'), null);
});

async function serve(db, tracker) {
  const srv = createApi(db, { tracker }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('the sign route moves the outcome to Backlog; off moves it to In Progress when work under it started, else To Do; the pause route is gone', async () => {
  const db = fresh();
  goal(db, 'O-1', { source: 'linear' }); kid(db, 'O-2', 'O-1', { source: 'linear' });
  goal(db, 'P-1', { source: 'linear' }); kid(db, 'P-2', 'P-1', { source: 'linear', blockers: ['O-2'] });
  goal(db, 'Q-1', { source: 'linear' }); kid(db, 'Q-2', 'Q-1', { source: 'linear' });
  const moved = [];
  const { srv, base } = await serve(db, { name: 'linear', moveTo: async (id, s) => { moved.push([id, s]); return true; } });
  const put = (id, b) => fetch(`${base}/api/tickets/${id}/sign`, { method: 'PUT', body: JSON.stringify(b) });
  try {
    const on = await put('O-1', { signed: true });
    assert.equal(on.status, 200);
    const o = await on.json();
    assert.equal(o.signed, true);
    assert.equal(o.holdsWork, true, 'nothing before it is open: the sign is what work waits on');
    assert.equal(db.ticket('O-1').intent, 'held');
    const list = await (await fetch(`${base}/api/tickets?limit=100`)).json();
    assert.equal(list.find(t => t.id === 'P-1').signed, false);
    assert.equal(list.find(t => t.id === 'P-2').explain, 'held: the stop sign on O-1');
    // A sign after open work holds no work yet.
    await put('P-1', { signed: true });
    assert.equal((await (await fetch(`${base}/api/tickets/P-1`)).json()).holdsWork, false);
    db.startRun({ id: 'O-2#1', ticket: 'O-2', job: 'build' });
    const off = await (await put('O-1', { signed: false })).json();
    assert.equal(off.signed, false);
    assert.equal(db.ticket('O-1').intent, 'open');
    await put('Q-1', { signed: true }); await put('Q-1', { signed: false });
    assert.deepEqual(moved, [['O-1', 'Backlog'], ['P-1', 'Backlog'], ['O-1', 'In Progress'], ['Q-1', 'Backlog'], ['Q-1', 'Todo']]);
    assert.equal((await put('O-2', { signed: true })).status, 400, 'a sign goes on an outcome only');
    assert.equal((await put('O-1', { signed: 'yes' })).status, 400);
    assert.equal((await put('NOPE', { signed: true })).status, 404);
    assert.equal((await fetch(`${base}/api/tickets/O-1/pause`, { method: 'PUT', body: '{"paused":true}' })).status, 404);
    assert.equal('paused' in db.ticket('O-1'), false);
  } finally { srv.close(); }
});

test('the sign route closes the outcome\'s open question, as a move to Backlog by hand does', async () => {
  const db = fresh();
  goal(db, 'O-1', { source: 'linear' }); kid(db, 'O-2', 'O-1', { source: 'linear' });
  ask(db, 'O-1', { need: { kind: 'ticket' }, text: 'Which?', choices: ['a', 'b'], suggestion: 'a', evidence: 'x' });
  const { srv, base } = await serve(db, { name: 'linear', moveTo: async () => true });
  try {
    await fetch(`${base}/api/tickets/O-1/sign`, { method: 'PUT', body: '{"signed":true}' });
    assert.equal(db.openQuestion('O-1'), null);
  } finally { srv.close(); }
});

const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

test('a running run behind a sign stops and keeps its commits; one whose pull request waits to merge goes on', async () => {
  const db = fresh();
  goal(db, 'A', { repo: 'x' }); kid(db, 'A-1', 'A', { repo: 'x' }); kid(db, 'A-2', 'A', { repo: 'x' });
  const held = new Map(), closed = [];
  const code = { ok: ctx => new Promise(ok => { held.set(ctx.ticket.id, () => ok({ ok: true })); }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 2 }], slots: 2, runbooks, code, adapters: { agent: { finish: async ({ run, done }) => { closed.push({ run, done }); } } } });
  assert.equal(await ctl.tick(), 2);
  assert.ok(await until(() => held.has('A-1') && held.has('A-2')));
  const [r1, r2] = ['A-1', 'A-2'].map(id => db.runsOf(id)[0].id);
  db.meta(`pr:${r2}`, 7); db.setStep(r2, 'arm', 'done', 'armed'); // A-2's pull request waits to merge
  db.upsertTicket({ id: 'A', source: 'test', intent: 'held', signed: true });
  await ctl.tick();
  assert.equal(db.run(r1).state, 'cancelling');
  assert.equal(db.run(r1).end_reason, 'withdrawn', 'a withdrawn run keeps its branch');
  assert.equal(db.run(r2).state, 'running', 'the merge goes on');
  for (const f of held.values()) f();
  await ctl.settle();
  assert.deepEqual(closed.find(c => c.run === r1), { run: r1, done: false }, 'its worktree closes as not done: its commits stay');
  assert.equal(db.ticket('A-1').stage, 'ready');
  assert.equal(db.ticket('A-2').stage, 'done', 'the merged ticket reaches Done');
  await ctl.tick();
  assert.equal(db.runsIn('running').length, 0, 'nothing starts behind the sign');
  db.upsertTicket({ id: 'A', source: 'test', intent: 'open', signed: false });
  assert.equal(await ctl.tick(), 1, 'work runs again once the sign is off');
  for (const f of held.values()) f();
  await ctl.settle();
});

test('behind a sign no note is read and no question is posted; the parked-tickets question skips the outcome', async () => {
  const db = fresh();
  goal(db, 'A'); kid(db, 'A-1', 'A'); kid(db, 'A-2', 'A', { intent: 'held' });
  db.upsertTicket({ id: 'A', source: 'test', intent: 'held', signed: true });
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
  db.addEvent({ key: 'n1', source: 'linear', type: 'note', ticket: 'A-1', payload: { text: 'please also' } });
  let read = 0;
  const ctl = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent: { interpret: async () => { read++; return { kind: 'note' }; } } } });
  await ctl.tick(); await ctl.settle();
  assert.equal(read, 0);
  assert.equal(db.pendingEvents().some(e => e.key === 'n1'), true, 'the note stays unread');
  ask(db, 'A-1', { need: { kind: 'ticket' }, text: 'Which?', choices: ['a', 'b'], suggestion: 'a', evidence: 'x' });
  const posted = [];
  const tracker = { comment: async (id, text) => { posted.push(id); } };
  const behind = id => id === 'A-1';
  await repost(db, { tracker }, { skip: behind });
  assert.deepEqual(posted, []);
  // The outcome itself is not held by intent here: only the sign keeps the parked-tickets question away.
  db.upsertTicket({ id: 'A', source: 'test', intent: 'open', signed: true });
  db.setIntent('A-1', 'held');
  const asked = [];
  await (unstick(db, ALL, { tracker: { comment: async id => asked.push(id) } }, {}) ?? Promise.resolve());
  assert.equal(db.openQuestion('A'), null, 'no parked-tickets question behind a sign');
});

test('a database with the old paused column, at this schema number, opens with the signed mark and without the flag', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sign-')), 'w.db');
  const db = open(file);
  db.upsertTicket({ id: 'A-1', source: 'linear', title: 'kept' });
  db.raw.exec('ALTER TABLE tickets DROP COLUMN signed; ALTER TABLE tickets ADD COLUMN paused INTEGER NOT NULL DEFAULT 0; UPDATE tickets SET paused=1');
  db.close();
  const again = open(file);
  const cols = again.raw.prepare('PRAGMA table_info(tickets)').all().map(c => c.name);
  assert.ok(cols.includes('signed') && !cols.includes('paused'));
  assert.equal(again.ticket('A-1').title, 'kept');
  assert.equal('signed' in again.ticket('A-1'), false);
  again.close();
});

test('no filing run for picks starts on an outcome behind a sign', async () => {
  const { FILING_RUNBOOK } = await import('../src/filing.mjs');
  const db = fresh();
  goal(db, 'H', { intent: 'held', signed: true }); kid(db, 'H-1', 'H');
  db.addEntry({ ticket: 'H-1', kind: 'pick', key: 'picked:H-1:1', body: { ticket: 'H-1', round: 1, title: 'x', answer: 'a', repo: null, findings: [] } });
  const ctl = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { filing: FILING_RUNBOOK }, adapters: {}, log: () => {} });
  await ctl.tick(); await ctl.settle();
  assert.equal(db.runsOf('H').length, 0);
  db.upsertTicket({ id: 'H', source: 'test', intent: 'open', signed: false });
  await ctl.tick(); await ctl.settle();
  assert.equal(db.runsOf('H').filter(r => r.job === 'filing').length, 1, 'it starts once the sign is off');
});
