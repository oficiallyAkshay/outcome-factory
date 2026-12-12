// Settings > Statuses: GET /api/statuses serves each tracker status with its meaning and where each write goes, PUT saves only
// the overrides and the tracker uses them at once, and a write that two statuses fit waits for a pick: nothing is written there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { restartKeys, saveStatus } from '../src/config.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { githubIssues } from '../adapters/tracker/github-issues.mjs';
import { FAKE_EMAIL } from './fixtures/fake-jira.mjs';
import { jira } from '../adapters/tracker/jira.mjs';

// A Linear team with two started states and no "In Progress": the running write fits both, so it is an ask.
const STATES = [['Backlog', 'backlog'], ['Todo', 'unstarted'], ['Doing', 'started'], ['Building', 'started'], ['In Review', 'started'], ['Done', 'completed'], ['Canceled', 'canceled'], ['Parked', 'paused']]
  .map(([name, type], position) => ({ id: `s-${name}`, name, type, position }));
function fakeLinear() {
  const state = { 'T-1': STATES[1] }, moves = [];
  const issue = id => ({ id: `uuid-${id}`, identifier: id, title: id, sortOrder: -1, updatedAt: '2026-12-01T00:00:00.000Z', state: state[id], parent: null, project: null,
    labels: { nodes: [] }, children: { nodes: [] }, inverseRelations: { nodes: [] }, attachments: { nodes: [] } });
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body);
    let data = {};
    if (/workflowStates/.test(b.query)) data = { workflowStates: { nodes: STATES.map(s => ({ ...s })) } };
    else if (/issueUpdate/.test(b.query)) { state[b.variables.i] = STATES.find(s => s.id === b.variables.s); moves.push([b.variables.i, state[b.variables.i].name]); data = { issueUpdate: { success: true } }; }
    else if (/issue\(id/.test(b.query)) data = { issue: issue(b.variables.id) };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000' }) });
  };
  return { fetchImpl, moves };
}

async function serve(db, opts) {
  const srv = createApi(db, opts).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const configWith = tracker => { const f = join(mkdtempSync(join(tmpdir(), 'of-statuses-')), 'config.json'); writeFileSync(f, JSON.stringify({ adapters: { tracker } })); return f; };

test('GET /api/statuses serves each Linear state with its meaning, each write with its status, and an ask for a write two states fit', async () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: fakeLinear().fetchImpl, states: { in: { Parked: 'held' } } });
  const { srv, base } = await serve(open(), { tracker: t, configFile: configWith({ kind: 'linear', team: 'T' }) });
  try {
    const r = await fetch(`${base}/api/statuses`);
    assert.equal(r.status, 200);
    const v = await r.json();
    assert.equal(v.tracker, 'linear');
    const by = Object.fromEntries(v.statuses.map(s => [s.name, s]));
    assert.deepEqual(by.Todo, { name: 'Todo', type: 'unstarted', team: 'T', means: 'open', default: 'open', own: false });
    assert.deepEqual([by.Backlog.means, by.Done.means, by.Canceled.means], ['held', 'closed', 'cancelled']);
    assert.deepEqual([by.Parked.means, by.Parked.default, by.Parked.own], ['held', null, true], 'a saved override shows as own; the default maps nothing');
    const w = Object.fromEntries(v.writes.map(x => [x.stage, x]));
    assert.deepEqual(w.ready, { stage: 'ready', status: 'Todo', default: 'Todo', own: false, fits: { T: ['Todo'] } });
    assert.deepEqual(w.waiting, { stage: 'waiting', status: null, default: null, own: false, fits: { T: [] } });
    assert.deepEqual(w.running.fits, { T: ['Doing', 'Building'] }, 'In Review holds a ticket, so it never fits');
    assert.deepEqual(v.asks, [{ stage: 'running', status: 'In Progress', fits: ['Doing', 'Building'], picked: null }]);
  } finally { srv.close(); }
});

test('while a write\'s ask is open no ticket moves there; PUT /api/statuses saves the pick and the next push uses it with no restart', async () => {
  const f = fakeLinear(), db = open();
  const file = configWith({ kind: 'linear', team: 'T' });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, pushFrom: 'start' });
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1');
  await t.push(db);
  assert.deepEqual(f.moves, [], 'the engine never guesses between Doing and Building');
  assert.match(db.entries('T-1', 'note').at(-1).body.text, /"In Progress" fits Doing, Building in T\. Pick one under Settings > Statuses/);
  await t.push(db);
  assert.deepEqual(f.moves, [], 'still nothing while the ask is open');

  const { srv, base } = await serve(db, { tracker: t, configFile: file });
  try {
    const r = await fetch(`${base}/api/statuses`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ in: { Parked: 'held' }, out: { running: 'Building' } }) });
    assert.equal(r.status, 200);
    const v = await r.json();
    assert.deepEqual(v.asks, []);
    assert.deepEqual(v.writes.find(w => w.stage === 'running'), { stage: 'running', status: 'Building', default: 'In Progress', own: true, fits: { T: ['Building'] } });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).adapters.tracker.states, { in: { Parked: 'held' }, out: { running: 'Building' } }, 'only the overrides are saved');
    await t.push(db);
    assert.deepEqual(f.moves, [['T-1', 'Building']], 'the owed write lands on the picked status');
    // An empty body takes every override away.
    assert.equal((await fetch(`${base}/api/statuses`, { method: 'PUT', body: '{}' })).status, 200);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).adapters.tracker.states, undefined);
    assert.equal((await fetch(`${base}/api/statuses`, { method: 'PUT', body: JSON.stringify({ out: { later: 'Done' } }) })).status, 400);
    assert.equal((await fetch(`${base}/api/statuses`, { method: 'PUT', body: JSON.stringify({ in: { Todo: 'soon' } }) })).status, 400);
  } finally { srv.close(); }
});

test('a tracker with no statuses answers 501, and a saved status override needs no restart', async () => {
  const { srv, base } = await serve(open(), {});
  try {
    assert.equal((await fetch(`${base}/api/statuses`)).status, 501);
    assert.equal((await fetch(`${base}/api/statuses`, { method: 'PUT', body: '{}' })).status, 501);
  } finally { srv.close(); }
  const a = { adapters: { tracker: { kind: 'linear', team: 'T' } } }, b = { adapters: { tracker: { kind: 'linear', team: 'T', states: { out: { ready: 'Next' } } } } };
  assert.deepEqual(restartKeys(a, b), []);
  assert.deepEqual(restartKeys(a, { adapters: { tracker: { kind: 'linear', team: 'U' } } }), ['adapters']);
});

test('GitHub Issues names its five statuses with no ask; Jira asks when two cancel-like statuses fit the stopped write', async () => {
  const gh = await githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl: async () => { throw new Error('no call'); } }).statuses();
  assert.deepEqual(gh.statuses.map(s => [s.name, s.means]), [['Ready', 'open'], ['Open', 'held'], ['Closed', 'closed'], ['Not planned', 'cancelled'], ['Duplicate', 'cancelled']]);
  assert.deepEqual(gh.asks, []);
  const statuses = [['To Do', 'new'], ['In Progress', 'indeterminate'], ['Done', 'done'], ["Won't do", 'done'], ['Duplicate', 'done']].map(([name, key]) => ({ name, statusCategory: { key } }));
  const fetchImpl = async url => new Response(JSON.stringify(/\/project\/P\/statuses$/.test(url) ? [{ name: 'Task', statuses }, { name: 'Bug', statuses: statuses.slice(0, 2) }] : {}), { status: 200, headers: new Headers() });
  const j = await jira({ apiKey: 'k', email: FAKE_EMAIL, site: 'x.atlassian.net', team: 'P', fetchImpl }).statuses();
  assert.deepEqual(j.statuses.map(s => [s.name, s.means]), [['To Do', 'open'], ['In Progress', 'open'], ['Done', 'closed'], ["Won't do", 'cancelled'], ['Duplicate', 'cancelled']]);
  assert.deepEqual(j.asks, [{ stage: 'stopped', status: 'Canceled', fits: ["Won't do", 'Duplicate'], picked: null }]);
});

test("a status question's answer adds one in override and keeps the overrides already saved", () => {
  const f = configWith({ kind: 'linear', team: 'T', states: { in: { Todo: 'ready' }, out: { ready: null } } });
  assert.deepEqual(saveStatus(f, 'Needs Owner', 'cancelled'), { in: { Todo: 'ready', 'Needs Owner': 'cancelled' }, out: { ready: null } });
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')).adapters.tracker.states.in, { Todo: 'ready', 'Needs Owner': 'cancelled' });
  const g = configWith({ kind: 'linear', team: 'T' });
  assert.deepEqual(saveStatus(g, 'Parked', 'held'), { in: { Parked: 'held' } });
});
