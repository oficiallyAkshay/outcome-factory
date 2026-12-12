// Linear's default statuses work with no `states` setting, and nothing is filed into Triage: a write by a name the team
// lacks picks a state of the same type that never holds a ticket, and a status nothing maps holds the ticket and asks once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController, STATUS_ASKED } from '../src/controller.mjs';
import { ask, settleClosedAsks } from '../src/questions.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { statusMap } from '../adapters/tracker/core.mjs';

const issue = (id, state) => ({ id: `uuid-${id}`, identifier: id, title: `Title ${id}`, sortOrder: -1, updatedAt: '2026-12-01T00:00:00.000Z',
  state, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, children: { nodes: [] } });

function fake(states) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body); calls.push(b);
    let data = {};
    if (/workflowStates/.test(b.query)) data = { workflowStates: { nodes: states } };
    else if (/teams\(/.test(b.query)) data = { teams: { nodes: [{ id: 'team-1' }] } };
    else if (/issueCreate/.test(b.query)) data = { issueCreate: { issue: { id: b.variables.input.id, identifier: 'T-9' } } };
    else if (/issueUpdate/.test(b.query)) data = { issueUpdate: { success: true } };
    else if (/issue\(id/.test(b.query)) data = { issue: issue('T-9', { name: 'To Do', type: 'unstarted' }) };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000' }) });
  };
  return { fetchImpl, calls };
}

// Linear's default workflow, with their real types.
const DEFAULTS = [['Triage', 'triage'], ['Backlog', 'backlog'], ['Todo', 'unstarted'], ['In Progress', 'started'], ['Done', 'completed'], ['Canceled', 'canceled'], ['Duplicate', 'canceled']];

test('a team with only Linear default statuses needs no states setting', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const by = Object.fromEntries(DEFAULTS.map(([name, type]) => { const k = t.toTicket(issue('T-1', { name, type })); return [name, [k.intent, k.unmapped ?? null]]; }));
  assert.deepEqual(by, { Triage: ['held', null], Backlog: ['held', null], Todo: ['open', null], 'In Progress': ['open', null],
    Done: ['closed', null], Canceled: ['cancelled', null], Duplicate: ['cancelled', null] });
  // "To Do" is Todo; a custom "Triage" of type unstarted is still held.
  assert.equal(t.toTicket(issue('T-2', { name: 'To Do', type: 'unstarted' })).intent, 'open');
  assert.equal(t.toTicket(issue('T-3', { name: 'Triage', type: 'unstarted' })).intent, 'held');
});

test('filing on a team with "To Do" and a custom "Triage" lands in "To Do", whatever their order', async () => {
  for (const states of [
    [{ id: 's-tri', name: 'Triage', type: 'unstarted', position: 0 }, { id: 's-todo', name: 'To Do', type: 'unstarted', position: 1 }],
    [{ id: 's-tri', name: 'Triage', type: 'unstarted', position: 0 }, { id: 's-blk', name: 'Blocked', type: 'unstarted', position: 1 }, { id: 's-ready', name: 'Ready', type: 'unstarted', position: 2 }],
  ]) {
    const f = fake(states);
    const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
    await t.create({ title: 'x', teamFrom: 'T-1', key: 'k1', start: true });
    const want = states.find(s => s.name === 'To Do' || s.name === 'Ready').id;
    assert.equal(f.calls.find(c => /issueCreate/.test(c.query)).variables.input.stateId, want);
    // moveTo 'Todo' (the default out.ready) picks the same state.
    assert.equal(await t.moveTo('T-1', 'Todo'), true);
    assert.equal(f.calls.filter(c => /issueUpdate/.test(c.query)).at(-1).variables.s, want);
  }
});

test('a team whose only unstarted state holds tickets is refused, never filed into it', async () => {
  const f = fake([{ id: 's-tri', name: 'Triage', type: 'unstarted', position: 0 }]);
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  await assert.rejects(t.create({ title: 'x', teamFrom: 'T-1', key: 'k1', start: true }), /no To Do state/);
  assert.equal(await t.moveTo('T-1', 'Todo'), false);
});

test('a status nobody mapped holds the ticket and asks one question in the app for that status, with four choices', async () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const k = t.toTicket(issue('T-1', { name: 'Parked', type: 'novel' }));
  assert.equal(k.intent, 'held');
  assert.equal(k.unmapped, 'Parked');
  const db = open();
  const c = createController(db, { adapters: { tracker: t } });
  for (const id of ['T-1', 'T-2']) {
    db.addEvent({ key: `e:${id}`, source: 'linear', type: 'ticket.upsert', ticket: id, payload: t.toTicket(issue(id, { name: 'Parked', type: 'novel' })) });
    await c.tick();
  }
  assert.equal(db.ticket('T-1').intent, 'held');
  const asks = ['T-1', 'T-2'].flatMap(id => db.entries(id, 'question')).filter(q => q.body.status?.name === 'Parked');
  assert.equal(asks.length, 1, 'one question for the status, not one per ticket');
  assert.deepEqual(asks[0].body.choices.map(x => x.label), ['open', 'held', 'done', 'dropped']);
  assert.equal(['T-1', 'T-2'].flatMap(id => db.entries(id, 'finding')).length, 0, 'no finding that sends the owner to a config file');
});

test('the answer to a status question is saved as a status override', async () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const saved = [];
  const db = open();
  const c = createController(db, { adapters: { tracker: t }, mapStatus: (name, meaning) => saved.push([name, meaning]) });
  db.addEvent({ key: 'e:T-1', source: 'linear', type: 'ticket.upsert', ticket: 'T-1', payload: t.toTicket(issue('T-1', { name: 'Needs Owner', type: 'novel' })) });
  await c.tick();
  const q = db.openQuestion('T-1');
  db.addEvent({ key: 'ui:answer:T-1', source: 'ui', type: 'answer', ticket: 'T-1', payload: { round: q.round, choice: 'dropped', text: '' } });
  await c.tick();
  assert.deepEqual(saved, [['Needs Owner', 'cancelled']]);
});

test('a ticket held for its status always has a question: its own, or the open question of its status', async () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const db = open();
  const c = createController(db, { adapters: { tracker: t } });
  // T-1 already waits on another question, so the status question goes on the next ticket in the status.
  db.upsertTicket({ id: 'T-1', source: 'linear', title: 'T-1' });
  ask(db, 'T-1', { text: 'Which name ships?', choices: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], suggestion: 'A', evidence: 'e', quoted: true });
  const ids = ['T-1', 'T-2', 'T-3', 'T-4'];
  for (const [i, id] of ids.entries()) {
    db.addEvent({ key: `e:${id}`, source: 'linear', type: 'ticket.upsert', ticket: id, payload: t.toTicket(issue(id, { name: i < 3 ? 'Needs Owner' : 'Parked', type: 'novel' })) });
    await c.tick();
  }
  for (const [i, id] of ids.entries()) {
    const name = i < 3 ? 'Needs Owner' : 'Parked';
    const at = db.kv(`${STATUS_ASKED}linear:${name}`);
    assert.equal(db.ticket(id).intent, 'held');
    assert.ok(db.openQuestion(id) || db.openQuestion(at)?.body.status?.name === name, `${id} is held with no question`);
  }
  assert.equal(db.kv(`${STATUS_ASKED}linear:Needs Owner`), 'T-2');
  // The carrier leaves the status and closes: its question closes unanswered, and the next ticket seen in the status carries it.
  db.upsertTicket({ id: 'T-2', source: 'linear', intent: 'closed' });
  settleClosedAsks(db);
  assert.equal(db.openQuestion('T-2'), null);
  db.addEvent({ key: 'e:T-3b', source: 'linear', type: 'ticket.upsert', ticket: 'T-3', payload: { ...t.toTicket(issue('T-3', { name: 'Needs Owner', type: 'novel' })), title: 'again' } });
  await c.tick();
  assert.equal(db.openQuestion('T-3')?.body.status?.name, 'Needs Owner');
});

test("the user's own mapping wins over Linear's names and types, and names match across case and spaces", () => {
  const m = statusMap({ in: { Triage: 'held', unstarted: 'open' }, out: {} }, { in: { 'to do': 'ready', unstarted: 'held' } });
  assert.equal(m.stageOf({ name: 'To Do', type: 'unstarted' }), 'ready');
  assert.equal(m.stageOf({ name: 'Triage', type: 'unstarted' }), 'held');
  assert.equal(m.stageOf({ name: 'Queued', type: 'unstarted' }), 'held');
  assert.equal(m.unmapped({ name: 'Queued', type: 'unstarted' }), null);
});
