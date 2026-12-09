// A ticket filed under an outcome carries its repository and, when it is for the owner's look, the owner-review role (owner, 2026-12-09:
// OSS-1987, 1995, 1996 and 1997 had no repo label, so no job was set and they never ran; OSS-1997 had no role).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { fileChild } from '../src/child.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

function world(parentRepo = 'unpoll') {
  const db = open(':memory:');
  const base = local({ db });
  const seen = [];
  const tracker = { ...base, create: t => { seen.push(t); return base.create(t); } };
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', ...(parentRepo ? { repo: parentRepo } : {}) });
  return { db, tracker, seen, code: builtins({ tracker }).code };
}

test('a ticket a review files with no repo takes its parent outcome\'s repo', async () => {
  const { db, seen, code } = world();
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'more', tickets: [{ title: 'Fix one' }, { title: 'Fix two', repo: 'astra' }] } } });
  assert.deepEqual(seen.map(t => t.repo), ['unpoll', 'astra']);
});

test('a leaf of a filed plan with no repo takes the repo of the head it sits under', async () => {
  const { db, seen, code } = world();
  const plan = { title: 'Fix the thing', goal: 'It works', lines: ['It works'], repo: 'unpoll', children: [{ title: 'Fix it', body: 'Do it', done: ['It works'] }] };
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'files', files: [plan] } } });
  const leaf = seen.find(t => t.title === 'Fix it');
  assert.equal(leaf.repo, 'unpoll');
});

test('a filed ticket whose text says "Owner review: yes", or whose plan gives roles, carries the owner-review role', async () => {
  const { db, tracker, seen } = world();
  await fileChild(db, { tracker }, 'G', { key: 'a', title: 'Look at the page', body: 'Owner review: yes\nShow him the page.' });
  await fileChild(db, { tracker }, 'G', { key: 'b', title: 'Another look', body: 'x', roles: ['owner-review'] });
  await fileChild(db, { tracker }, 'G', { key: 'c', title: 'Plain work', body: 'x' });
  assert.deepEqual(seen.map(t => t.roles ?? []), [['owner-review'], ['owner-review'], []]);
  assert.deepEqual(await tracker.roles(db.children('G').find(t => t.title === 'Look at the page').id), ['owner-review']);
});

test('Linear create writes the role record link for a ticket filed with roles', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    const q = body.query, v = body.variables;
    let data;
    if (/teams\(/.test(q)) data = { teams: { nodes: [{ id: 'team-1' }] } };
    else if (/issueLabels\(/.test(q)) data = { issueLabels: { nodes: [{ id: `label-${v.n}` }] } };
    else if (/attachmentCreate/.test(q)) data = { attachmentCreate: { success: true } };
    else if (/issueCreate/.test(q)) data = { issueCreate: { issue: { id: v.input.id, identifier: 'OSS-9' } } };
    else if (/issue\(id:\$id\)\{id\}/.test(q)) data = { issue: { id: `uuid-${v.id}` } };
    else data = { issue: { id: 'uuid-9', identifier: 'OSS-9', title: 'T', sortOrder: -1, updatedAt: '2026-12-09T00:00:00.000Z', state: { name: 'Todo', type: 'unstarted' }, parent: { identifier: 'OSS-1' }, project: null, labels: { nodes: [{ name: 'repo:ensemble' }] }, children: { nodes: [] }, inverseRelations: { nodes: [] } } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) });
  };
  const t = linear({ apiKey: 'k', team: 'OSS', fetchImpl });
  await t.create({ title: 'Look', body: 'x', parent: 'OSS-1', key: 'k-look', repo: 'ensemble', roles: ['owner-review'] });
  const a = calls.find(c => /attachmentCreate/.test(c.query)).variables.input;
  assert.match(a.url, /^https:\/\/nirman-role\.invalid\/1\/.*\?roles=owner-review&at=\d+$/);
  assert.equal(a.title, 'Role: owner-review');
});
