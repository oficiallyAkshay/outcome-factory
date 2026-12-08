// A step's outward effects carry a key run/step/index, so a resume after a crash repeats none of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

test('tracker.comment and outcome.apply give the tracker the step key, the same on a resume', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G-1', source: 's', stage: 'running' });
  const seen = [];
  const tracker = { name: 'fake',
    comment: async (id, text, key) => { seen.push(['comment', key]); },
    create: async ({ key }) => { seen.push(['create', key]); return { id: `N-${seen.length}`, title: 't' }; } };
  const adapters = { tracker, agent: { run: async () => ({ status: 'done', verdict: 'more', result: 'r', tickets: [{ title: 'a' }, { title: 'b' }] }) } };
  const runbook = { id: 'rb', steps: [
    { id: 'review', kind: 'agent', index: '/r.md' },
    { id: 'apply', kind: 'code', run: 'outcome.apply' },
    { id: 'say', kind: 'code', run: 'tracker.comment' }] };
  await runJob(db, { run: 'run1', runbook, ticket: db.ticket('G-1'), code: builtins(adapters).code, adapters });
  const keys = seen.map(s => s.join(' '));
  assert.deepEqual(keys, ['create run1/rb/apply/0', 'create run1/rb/apply/1', 'comment run1/rb/say']);
});

test('a Linear issue made before a crash is found by its key on the resume, never made twice', async () => {
  const calls = [];
  const made = new Set();
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    let data;
    if (/teams\(/.test(body.query)) data = { teams: { nodes: [{ id: 'team-uuid' }] } };
    else if (/issueCreate/.test(body.query)) { made.add(body.variables.input.id); data = { issueCreate: { issue: { id: body.variables.input.id, identifier: 'T-9' } } }; }
    else if (/issueRelationCreate/.test(body.query)) data = { issueRelationCreate: { success: true } };
    else if (/issue\(id/.test(body.query)) {
      const id = body.variables.id;
      if (/^[0-9a-f]{8}-/.test(id) && !made.has(id)) return new Response(JSON.stringify({ errors: [{ message: 'Entity not found' }] }), { status: 200 });
      data = { issue: { id: `uuid-${id}`, identifier: 'T-9', title: 'A', sortOrder: 0, updatedAt: '2026-12-01T00:00:00.000Z', labels: { nodes: [] }, children: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] } } };
    }
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl });
  await t.create({ title: 'A', parent: 'T-1', key: 'run1/rb/apply/0' });
  await t.create({ title: 'A', parent: 'T-1', key: 'run1/rb/apply/0' }); // the resume
  assert.equal(calls.filter(c => /issueCreate/.test(c.query)).length, 1);
  await t.create({ title: 'B', parent: 'T-1', key: 'run1/rb/apply/1' });
  assert.equal(calls.filter(c => /issueCreate/.test(c.query)).length, 2);
});
