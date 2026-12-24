// The Jira tracker, end to end against a fake Jira Cloud REST API: an issue is read, run and moved to Done. Statuses map by
// their category, parents are the parent field, blockers are "Blocks" links, and the engine's words go out as comments that are never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { pullAndTick } from '../src/intake.mjs';
import { buildEngine } from '../src/engine.mjs';
import { validate, SCHEMAS } from '../src/schema.mjs';
import { jira, adfText } from '../adapters/tracker/jira.mjs';
import { fakeJira, FAKE_EMAIL } from './fixtures/fake-jira.mjs';

const make = (api, more = {}) => jira({ apiKey: 'test-key', email: FAKE_EMAIL, site: 'example.atlassian.net', team: 'PROJ', fetchImpl: api.fetchImpl, ...more });

function board() {
  const api = fakeJira(), db = open(), tracker = make(api, { pushFrom: 'start' }), ran = [];
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'work' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 2 }], slots: 2, runbooks, adapters: { tracker },
    code: { work: ({ ticket }) => { ran.push(ticket.id); return 1; } } });
  const turn = async () => { await pullAndTick({ cfg: {}, db, adapters: { tracker }, ctl }, { warn: () => {} }); await ctl.settle(); await tracker.push(db); };
  return { api, db, tracker, ran, turn };
}

test('an issue in To Do is read, run and moved to Done; an issue in Backlog is never started', async () => {
  const b = board();
  b.api.add({ summary: 'Fix the typo' });
  b.api.add({ summary: 'Someday: a dark theme', status: 'Backlog' });
  for (let k = 0; k < 4; k++) await b.turn();
  assert.deepEqual(b.ran, ['PROJ-1']);
  assert.equal(b.db.ticket('PROJ-1').stage, 'done');
  assert.equal(b.api.statusOf('PROJ-1'), 'Done');
  assert.equal(b.db.ticket('PROJ-2').intent, 'held');
  assert.equal(b.api.statusOf('PROJ-2'), 'Backlog', 'never written');
});

test('the parent field names the outcome and a Blocks link names the blocker; an epic is reviewed, never built', async () => {
  const api = fakeJira(), t = make(api);
  const epic = api.add({ summary: 'A goal', type: 'Epic' }).key;
  const blocker = await t.create({ title: 'Blocker', parent: epic, key: 'k:b' });
  const child = await t.create({ title: 'Child', parent: epic, key: 'k:c', repo: 'app', blockers: [blocker.id] });
  assert.deepEqual(api.links.map(l => [l.from, l.to]), [[blocker.id, child.id]], 'the inward issue of the link is the blocker');
  api.setStatus(blocker.id, 'Done');
  const by = Object.fromEntries((await t.pull()).map(e => [e.ticket, e.payload]));
  assert.deepEqual([by[epic].job, by[epic].parent, by[epic].outcome], ['review', null, epic]);
  assert.deepEqual([by[child.id].parent, by[child.id].blockers, by[child.id].closedBlockers, by[child.id].repo, by[child.id].job], [epic, [blocker.id], [blocker.id], 'app', 'build']);
  // An epic in Backlog is parked: a stop sign on its tree.
  api.setStatus(epic, 'Backlog');
  assert.equal((await t.pull()).find(e => e.ticket === epic).payload.signed, true);
});

test('a child of a task is filed as a sub-task, a child of an epic as a task, and never in Backlog', async () => {
  const api = fakeJira(), t = make(api);
  const task = api.add({ summary: 'Parent: a goal', type: 'Task' }).key, epic = api.add({ summary: 'A goal', type: 'Epic' }).key;
  const a = await t.create({ title: 'A', parent: task, key: 'k:a' }), b = await t.create({ title: 'B', parent: epic, key: 'k:b' });
  assert.deepEqual([api.find(a.id).type, api.find(b.id).type], ['Subtask', 'Task']);
  assert.deepEqual([api.statusOf(a.id), api.statusOf(b.id), b.intent], ['To Do', 'To Do', 'open']);
  // A project whose first status is Backlog: a ticket filed to start moves to To Do.
  const scrum = fakeJira({ first: 'Backlog' });
  assert.equal(scrum.statusOf((await make(scrum).create({ title: 'C', key: 'k:c' })).id), 'To Do');
});

test('a Done status is closed; a Done-category status or resolution that reads cancelled is cancelled; an unknown category is asked about', async () => {
  const api = fakeJira(), t = make(api);
  for (const s of ['To Do', 'In Progress', 'Backlog', 'Done', 'Canceled']) api.add({ summary: s, status: s });
  const r = api.add({ summary: 'Resolved', status: 'Done' }); r.resolution = 'Duplicate';
  const db = open();
  for (const n of [5, 6]) db.upsertTicket({ id: `PROJ-${n}`, source: 'jira' }); // a whole read skips cancelled ones the engine never held
  assert.deepEqual((await t.pull(db)).map(e => e.payload.intent), ['open', 'open', 'held', 'closed', 'cancelled', 'cancelled']);
  const odd = { key: 'PROJ-9', fields: { summary: 'x', status: { name: 'Parked', statusCategory: { key: 'undefined' } }, labels: [], updated: '2026-12-01T00:00:00.000+0000' } };
  assert.deepEqual([t.toTicket(odd).intent, t.toTicket(odd).unmapped], ['held', 'Parked']);
});

test('a stop because a run failed posts its reason as one comment, kept by an issue property, and leaves the status; a person\'s cancel moves the issue to Canceled; no comment is read', async () => {
  const b = board();
  b.api.add({ summary: 'Do a thing' });
  b.db.upsertTicket({ id: 'PROJ-1', source: 'jira', job: 'build', intent: 'open' });
  b.db.addEntry({ ticket: 'PROJ-1', kind: 'finding', body: { error: 'the build broke', kind: 'fatal', step: 'build' } });
  b.db.addEntry({ ticket: 'PROJ-1', kind: 'stage', body: { stage: 'stopped', cause: 'failed' } });
  const before = b.api.statusOf('PROJ-1');
  await b.tracker.push(b.db); await b.tracker.push(b.db);
  const said = b.api.find(1).comments.map(c => adfText(c.body));
  assert.equal(said.length, 1, 'posted once');
  assert.match(said[0], /The engine stopped work on this ticket \(fatal\): the step build failed: the build broke/);
  assert.equal(b.api.statusOf('PROJ-1'), before, 'a failed run keeps the tracker status');
  b.db.addEntry({ ticket: 'PROJ-1', kind: 'stage', body: { stage: 'stopped', cause: 'person', by: 'answer:PROJ-1:1' } });
  await b.tracker.push(b.db);
  assert.equal(b.api.statusOf('PROJ-1'), 'Canceled');
  assert.ok(!b.api.calls.some(q => /^GET .*\/comment/.test(q)), 'no comment is read');
});

test('a person\'s rich text reads as plain lines, so a Done-when task list is ticked', async () => {
  const api = fakeJira(), t = make(api);
  api.add({ summary: 'Parent: a goal', type: 'Epic', description: { type: 'doc', version: 1, content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Done when' }] },
    { type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'TODO' }, content: [{ type: 'text', text: 'it loads' }] }] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a note' }] }] }] }] } });
  assert.equal((await t.read('PROJ-1')).body, '## Done when\n- [ ] it loads\n- a note');
  await t.tick('PROJ-1', 1, 'it loads');
  assert.equal(adfText(api.find(1).description), '## Done when\n- [x] it loads\n- a note');
});

test('it signs in with the email and API token, and a 429 sets the retry time from the ISO reset header', async () => {
  const api = fakeJira(), seen = [];
  const t = make(api, { fetchImpl: (u, i) => { seen.push([u, i.headers.authorization]); return api.fetchImpl(u, i); }, now: () => 1_000 });
  await t.pull();
  assert.deepEqual(seen[0], ['https://example.atlassian.net/rest/api/3/search/jql', `Basic ${Buffer.from(`${FAKE_EMAIL}:test-key`).toString('base64')}`]);
  api.limit(120_000);
  assert.equal((await t.pull().catch(e => e)).retryAt, 120_000);
});

test('the config takes kind jira with a site and a project, and the engine builds the adapter from it', async () => {
  const tracker = { kind: 'jira', site: 'example.atlassian.net', team: 'PROJ', email: FAKE_EMAIL, issueType: 'Story', subtaskType: 'Sub-task' };
  assert.deepEqual(validate(SCHEMAS.config, { adapters: { tracker } }).filter(e => /tracker/.test(e.path)), []);
  const e = await buildEngine({ adapters: { tracker }, db: '/nonexistent/x.db', runbooks: {} });
  assert.deepEqual([e.adapters.tracker.name, e.adapters.tracker.stage], ['jira', 'alpha']);
});

test('setRepo leaves one repo: label, roles come from role: labels, and a missing issue is named', async () => {
  const api = fakeJira(), t = make(api);
  const made = await t.create({ title: 'A', body: 'Work.', key: 'k:a', repo: 'web', roles: ['audit-pick'] });
  await t.setRepo(made.id, 'app');
  assert.deepEqual(api.find(made.id).labels.filter(l => l.startsWith('repo:')), ['repo:app']);
  assert.deepEqual(await t.roles(made.id), ['audit-pick']);
  await assert.rejects(t.setRepo('PROJ-99', 'app'), /no issue PROJ-99/);
  assert.equal(await t.read('PROJ-99'), null);
  assert.equal(await t.moveTo('PROJ-99', 'Done'), false);
});
