// fileOutcome through the real Linear adapter (the network stubbed): what lands in Linear, and what a reused head gains.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fileOutcome } from '../src/outcome-file.mjs';
import { doneWhenDetail } from '../src/stage.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

function fakeLinear() {
  const calls = [];
  const issues = new Map(); // identifier -> the issue as Linear would return it
  let n = 100;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const q = body.query, v = body.variables;
    let data;
    if (/teams\(/.test(q)) data = { teams: { nodes: [{ id: 'team-1' }] } };
    else if (/workflowStates/.test(q)) data = { workflowStates: { nodes: [{ id: 'st-backlog', name: 'Backlog', type: 'backlog' }, { id: 'st-todo', name: 'Todo', type: 'unstarted' }] } };
    else if (/issueLabels\(/.test(q)) data = { issueLabels: { nodes: [{ id: `label-${v.n}` }] } };
    else if (/issueCreate/.test(q)) {
      const identifier = `OSS-${n++}`;
      issues.set(identifier, { id: v.input.id, identifier, input: v.input });
      data = { issueCreate: { issue: { id: v.input.id, identifier } } };
    } else if (/issueUpdate/.test(q)) {
      const i = [...issues.values()].find(x => x.identifier === v.i || x.id === v.i);
      if (i) i.input = { ...i.input, description: v.d };
      data = { issueUpdate: { success: true } };
    } else if (/issue\(id:\$id\)\{description\}/.test(q)) data = { issue: { description: issues.get(v.id)?.input.description ?? null } };
    else if (/issue\(id:\$id\)\{id identifier/.test(q)) {
      const i = issues.get(v.id) ?? [...issues.values()].find(x => x.id === v.id);
      const names = (i.input.labelIds ?? []).map(l => l.replace(/^label-/, ''));
      data = { issue: { id: i.id, identifier: i.identifier, title: i.input.title, description: i.input.description, sortOrder: -1, updatedAt: '2026-12-09T00:00:00.000Z',
        state: { name: 'Backlog', type: 'backlog' }, parent: { identifier: String(i.input.parentId).replace(/^uuid-/, '') }, project: null, labels: { nodes: names.map(name => ({ name })) }, children: { nodes: [] }, inverseRelations: { nodes: [] } } };
    } else if (/issue\(id:\$id\)\{id\}/.test(q)) data = { issue: { id: `uuid-${v.id}` } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) });
  };
  return { fetchImpl, calls, issues };
}

function world() {
  const f = fakeLinear();
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'linear', title: 'Keep it safe', body: 'Goal.\n\n## Done when\n- Every hole is closed\n', job: 'review', intent: 'open' });
  const tracker = linear({ apiKey: 'k', team: 'OSS', fetchImpl: f.fetchImpl });
  return { f, db, adapters: { tracker }, rules: {} };
}
const SPEC = { key: 'k1', parent: 'OSS-1', title: 'Fix the leaks', why: 'Close every leak found.', line: 1,
  children: [{ key: 'a', title: 'Rotate the key', body: 'It sits in history.', done: ['The key is rotated'], repo: 'ensemble' }, { key: 'b', title: 'Scan in CI', body: 'No scan.', repo: 'astra' }] };

test('fileOutcome through Linear files the head and the children in To Do, under the right parents, with labels and Done-when', async () => {
  const { f, db, adapters, rules } = world();
  const r = await fileOutcome(db, adapters, rules, SPEC);
  const made = [...f.issues.values()].map(i => i.input);
  assert.equal(made.length, 3);
  const [head, ...kids] = made;
  assert.equal(head.stateId, 'st-todo');
  assert.equal(head.parentId, 'uuid-OSS-1', 'the head sits under the parent');
  assert.deepEqual(head.labelIds, ['label-job:review'], 'the head carries the job label of the outcome review');
  assert.match(head.description, /## Done when/);
  assert.deepEqual(kids.map(k => [k.stateId, k.parentId, k.labelIds]), [['st-todo', `uuid-${r.head}`, ['label-repo:ensemble']], ['st-todo', `uuid-${r.head}`, ['label-repo:astra']]]);
  assert.ok(kids.every(k => /## Done when/.test(k.description)));
});

test('a reused head gains the new Done-when lines in Linear and in the engine, and the new child serves the new line', async () => {
  const { f, db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, { ...SPEC, lines: ['Fixed: Rotate the key', 'Fixed: Scan in CI'], children: SPEC.children.map((k, i) => ({ ...k, line: i + 1 })) });
  const second = await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', reuse: first.head, lines: ['Fixed: Close the open port'], children: [{ key: 'c', title: 'Close the open port', body: 'Port 22.', repo: 'ensemble', line: 1 }] });
  assert.equal(second.head, first.head);
  const want = ['Fixed: Rotate the key', 'Fixed: Scan in CI', 'Fixed: Close the open port'];
  assert.deepEqual(doneWhenDetail(db.ticket(first.head).body).map(l => l.text), want);
  const written = f.calls.filter(c => /issueUpdate/.test(c.query)).map(c => c.variables.d);
  assert.equal(written.length, 1, 'Linear was told once');
  assert.deepEqual(doneWhenDetail(written[0]).map(l => l.text), want);
  assert.equal(db.ticket(second.children[0]).line, 3);
});

test('a reused head is left alone when it already holds every line', async () => {
  const { f, db, adapters, rules } = world();
  const first = await fileOutcome(db, adapters, rules, SPEC);
  await fileOutcome(db, adapters, rules, { ...SPEC, key: 'k2', reuse: first.head });
  assert.equal(f.calls.filter(c => /issueUpdate/.test(c.query)).length, 0);
});
