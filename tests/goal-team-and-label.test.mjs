// POST /api/goals files a goal with a work stream in the team that holds most of that stream's outcomes (the rule of
// `outcome-factory file`), and a label name that exists already is used, never made again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { streamTeam } from '../src/filing-door.mjs';
import { fileGoal } from '../src/outcomes.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const head = (id, team) => ({ id, source: 'linear', team, title: `Goal ${id}`, body: '## Done when\n\n- Done\n      It is done.\n', job: 'review', intent: 'open', repo: 'r' });

test('streamTeam picks the team with most of the stream outcomes, the first on a tie, null for none', () => {
  const db = open(':memory:');
  for (const [id, team] of [['A-1', 'A'], ['B-1', 'B'], ['B-2', 'B']]) db.upsertTicket(head(id, team));
  const inStream = s => (s === 'web' ? ['A-1', 'B-1', 'B-2'] : s === 'tie' ? ['A-1', 'B-1'] : []);
  assert.equal(streamTeam(db, 'web', { inStream }), 'B');
  assert.equal(streamTeam(db, 'tie', { inStream }), 'A');
  assert.equal(streamTeam(db, 'empty', { inStream }), null);
  assert.equal(streamTeam(db, null, { inStream }), null);
});

test('streamTeam counts open outcomes first; closed ones only when none is open', () => {
  const db = open(':memory:');
  const mk = (id, team, intent) => db.upsertTicket({ ...head(id, team), intent });
  for (let i = 1; i <= 4; i++) mk(`A-${i}`, 'A', 'closed');
  for (let i = 1; i <= 2; i++) mk(`B-${i}`, 'B', 'open');
  mk('C-1', 'C', 'closed'); mk('C-2', 'C', 'closed'); mk('D-1', 'D', 'closed');
  const inStream = s => (s === 'mixed' ? ['A-1', 'A-2', 'A-3', 'A-4', 'B-1', 'B-2'] : ['A-1', 'A-2', 'A-3', 'A-4', 'C-1', 'C-2', 'D-1']);
  assert.equal(streamTeam(db, 'mixed', { inStream }), 'B');
  assert.equal(streamTeam(db, 'closed', { inStream }), 'A');
});

function fake({ existing = [], dupOnCreate = false } = {}) {
  const calls = []; let n = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    const q = body.query, v = body.variables;
    let data, errors;
    if (/teams\(/.test(q)) data = { teams: { nodes: [{ id: `team-${v.k}` }] } };
    else if (/workflowStates/.test(q)) data = { workflowStates: { nodes: [{ id: 'st-todo', name: 'Todo', type: 'unstarted' }] } };
    else if (/issueLabels\(/.test(q)) data = { issueLabels: { nodes: existing.filter(l => l.name.toLowerCase() === v.n.toLowerCase()).map(l => ({ id: l.id })) } };
    else if (/issueLabelCreate/.test(q)) {
      if (dupOnCreate) { existing.push({ id: 'l-late', name: v.input.name }); errors = [{ message: 'duplicate label name' }]; }
      else data = { issueLabelCreate: { issueLabel: { id: `new-${v.input.name}` } } };
    } else if (/issueCreate/.test(q)) data = { issueCreate: { issue: { id: v.input.id, identifier: `OSS-${900 + n++}` } } };
    else data = { issue: null };
    return new Response(JSON.stringify(errors ? { errors } : { data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) });
  };
  return { calls, fetchImpl };
}

test('a goal files in the team it is given, and an existing label is used, not made again', async () => {
  const f = fake({ existing: [{ id: 'l-stream', name: 'Stream:OF-System' }] });
  const t = linear({ apiKey: 'k', team: ['AST', 'OSS'], fetchImpl: f.fetchImpl });
  const db = open(':memory:'); db.setTracker?.('linear');
  await t.create({ title: 'Audit', body: 'Goal.', parent: null, teamFrom: 'OSS', key: 'goal:g1', stream: 'OF-System', job: 'review' }).catch(() => {});
  const create = f.calls.find(c => /issueCreate/.test(c.query));
  assert.equal(create.variables.input.teamId, 'team-OSS');
  assert.ok(create.variables.input.labelIds.includes('l-stream'));
  assert.equal(f.calls.some(c => /issueLabelCreate/.test(c.query) && /stream:of-system/i.test(c.variables.input.name)), false);
});

test('a label made by another filing at once is used when the create is refused as a duplicate', async () => {
  const f = fake({ dupOnCreate: true });
  const t = linear({ apiKey: 'k', team: ['AST', 'OSS'], fetchImpl: f.fetchImpl });
  await t.create({ title: 'Audit', body: 'Goal.', parent: null, teamFrom: 'OSS', key: 'goal:g2', stream: 'OF-System', job: 'review' }).catch(() => {});
  const create = f.calls.find(c => /issueCreate/.test(c.query));
  assert.ok(create.variables.input.labelIds.includes('l-late'));
});

test('fileGoal passes the team to the tracker', async () => {
  const db = open(':memory:'); let got;
  db.tracker = () => 'fake';
  const tracker = { name: 'fake', create: async o => { got = o; return { id: 'OSS-5', title: o.title, body: o.body, job: 'review' }; } };
  await fileGoal(db, tracker, { title: 'T', body: 'B', repo: null }, { job: 'review', stream: 'web', teamFrom: 'OSS' }).catch(() => {});
  assert.equal(got.teamFrom, 'OSS');
  assert.equal(got.stream, 'web');
});
