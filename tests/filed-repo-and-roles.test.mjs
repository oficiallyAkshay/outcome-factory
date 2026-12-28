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
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'more', tickets: [{ title: 'Fix one' }, { title: 'Fix two', repo: 'acme' }] } } });
  assert.deepEqual(seen.map(t => t.repo), ['unpoll', 'acme']);
});

test('a leaf of a filed plan with no repo takes the repo of the head it sits under', async () => {
  const { db, seen, code } = world();
  const plan = { title: 'Fix the thing', goal: 'It works', lines: ['It works'], repo: 'unpoll', children: [{ title: 'Fix it', body: 'Do it', done: ['It works'] }] };
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'files', files: [plan] } } });
  const leaf = seen.find(t => t.title.replace(/ \[[^\]]+\]$/, '') === 'Fix it'); // a ticket on a line carries its key
  assert.equal(leaf.repo, 'unpoll');
});

test('a filed ticket whose text says "Owner review: yes", or whose plan gives roles, carries the owner-review role', async () => {
  const { db, tracker, seen } = world();
  await fileChild(db, { tracker }, 'G', { key: 'a', title: 'Look at the page', body: 'Owner review: yes\nShow him the page.' });
  await fileChild(db, { tracker }, 'G', { key: 'b', title: 'Another look', body: 'x', roles: ['owner-review'] });
  await fileChild(db, { tracker }, 'G', { key: 'c', title: 'Plain work', body: 'x' });
  // Each is the engine's own filing, so it carries the engine mark beside its roles (src/child.mjs fileChild).
  assert.deepEqual(seen.map(t => t.roles ?? []), [['owner-review', 'engine'], ['owner-review', 'engine'], ['engine']]);
  assert.deepEqual(await tracker.roles(db.children('G').find(t => t.title === 'Look at the page').id), ['owner-review', 'engine']);
});

test('Linear create writes the role record link for a ticket filed with roles', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    const q = body.query, v = body.variables;
    let data;
    if (/teams\(/.test(q)) data = { teams: { nodes: [{ id: 'team-1' }] } };
    else if (/issueLabels\(/.test(q)) data = { issueLabels: { nodes: [{ id: `label-${v.n}` }] } };
    else if (/workflowStates/.test(q)) data = { workflowStates: { nodes: [{ id: 'st-todo', name: 'Todo', type: 'unstarted' }] } };
    else if (/attachmentCreate/.test(q)) data = { attachmentCreate: { success: true } };
    else if (/issueCreate/.test(q)) data = { issueCreate: { issue: { id: v.input.id, identifier: 'OSS-9' } } };
    else if (/issue\(id:\$id\)\{id\}/.test(q)) data = { issue: { id: `uuid-${v.id}` } };
    else data = { issue: { id: 'uuid-9', identifier: 'OSS-9', title: 'T', sortOrder: -1, updatedAt: '2026-12-09T00:00:00.000Z', state: { name: 'Todo', type: 'unstarted' }, parent: { identifier: 'OSS-1' }, project: null, labels: { nodes: [{ name: 'repo:ensemble' }] }, children: { nodes: [] }, inverseRelations: { nodes: [] } } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) });
  };
  const t = linear({ apiKey: 'k', team: 'OSS', fetchImpl });
  await t.create({ title: 'Look', body: 'x', parent: 'OSS-1', key: 'k-look', repo: 'ensemble', roles: ['owner-review'] });
  const a = calls.find(c => /attachmentCreate/.test(c.query)).variables.input;
  assert.match(a.url, /^https:\/\/board-role\.invalid\/1\/.*\?roles=owner-review&at=\d+$/);
  assert.equal(a.title, 'Role: owner-review');
});

// No filed ticket lacks a repository: under an outcome with no label of its own, a ticket takes its "Repository:"
// line, else the one the tickets serving its Done-when line share, else the one the tickets beside it share.
test('a ticket filed under an outcome with no repo takes its Repository line, its Done-when line\'s tickets, else the tickets beside it', async () => {
  const { db, tracker, seen } = world(null);
  await fileChild(db, { tracker }, 'G', { key: 'a', title: 'First', body: 'Do it.\nRepository: web', line: 1 });
  await fileChild(db, { tracker }, 'G', { key: 'b', title: 'Second', body: 'x', repo: 'api', line: 2 });
  await fileChild(db, { tracker }, 'G', { key: 'c', title: 'Make this true: two', body: 'x', line: 2 });
  await fileChild(db, { tracker }, 'G', { key: 'd', title: 'Make this true: three', body: 'x', line: 3 });
  assert.deepEqual(seen.map(t => t.repo ?? null), ['web', 'api', 'api', null], 'web and api beside it: no one repository, so none');
  const { db: db2, tracker: t2, seen: s2 } = world(null);
  await fileChild(db2, { tracker: t2 }, 'G', { key: 'a', title: 'One', body: 'x', repo: 'web', line: 1 });
  await fileChild(db2, { tracker: t2 }, 'G', { key: 'b', title: 'Make this true: two', body: 'x', line: 2 });
  assert.equal(s2[1].repo, 'web');
});

// The ticket that asked which repository it was for named it on its "Repository:" line, followed by its folder (2026-12-12).
test('a Repository line followed by a folder or file list still names the repository', async () => {
  for (const line of ['Repository: web, site/ (site/index.html, site/scenes/*).', 'Repository: `web` (the site folder)', 'Repository: web.']) {
    const { db, tracker, seen } = world(null);
    await fileChild(db, { tracker }, 'G', { key: 'a', title: 'First', body: `Do it.\n${line}`, line: 1 });
    assert.equal(seen[0].repo, 'web', line);
  }
});

test('Linear setRepo makes a missing repo: label and puts it in place of another repo: label', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    const q = body.query;
    let data;
    if (/labels\{nodes\{id name\}\}/.test(q)) data = { issue: { id: 'uuid-5', team: { id: 'team-1' }, labels: { nodes: [{ id: 'l-bug', name: 'bug' }, { id: 'l-old', name: 'repo:api' }] } } };
    else if (/issueLabels\(/.test(q)) data = { issueLabels: { nodes: [] } };
    else if (/issueLabelCreate/.test(q)) data = { issueLabelCreate: { issueLabel: { id: 'l-web' } } };
    else data = { issueUpdate: { success: true } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) });
  };
  await linear({ apiKey: 'k', team: 'OSS', fetchImpl }).setRepo('OSS-5', 'web');
  assert.deepEqual(calls.find(c => /issueLabelCreate/.test(c.query)).variables.input, { teamId: 'team-1', name: 'repo:web' });
  assert.deepEqual(calls.find(c => /issueUpdate/.test(c.query)).variables, { i: 'uuid-5', l: ['l-bug', 'l-web'] });
});

test('a ticket filed for a repository named by its GitHub name carries the known key on its label', async () => {
  const { db, tracker, seen } = world('engine-key');
  const adapters = { tracker, repos: ['engine-key', 'web-key'], repoInfo: { 'engine-key': { github: 'acme/widgets' }, 'web-key': { github: 'acme/site' } } };
  for (const name of ['widgets', 'acme/widgets']) {
    await fileChild(db, adapters, 'G', { key: `k-${name}`, title: `Fix ${name}`, body: 'x', repo: name });
  }
  assert.deepEqual(seen.map(t => t.repo), ['engine-key', 'engine-key']);
});

test('a review plan cannot give a ticket the revert role, and a child under an owner-review parent keeps owner-review', async () => {
  const { db, seen, code } = world();
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'more', tickets: [{ title: 'Undo it', roles: ['revert'] }] } } });
  assert.equal(seen[0].roles.includes('revert'), false);
  const w = world();
  w.db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'unpoll', roles: ['owner-review'] });
  await w.code['outcome.apply']({ db: w.db, run: 'G#2', ticket: w.db.ticket('G'), step: {}, outputs: { review: { verdict: 'more', tickets: [{ title: 'Child', roles: ['revert'] }] } } });
  assert.ok(w.seen[0].roles.includes('owner-review'));
  assert.equal(w.seen[0].roles.includes('revert'), false);
});

test('a files plan from a review keeps only owner-review on its leaves', async () => {
  const { db, seen, code } = world();
  const plan = { title: 'Fix the thing', goal: 'It works', lines: ['It works'], repo: 'unpoll', roles: ['revert'], children: [
    { title: 'Undo it', body: 'Do it', done: ['It works'], roles: ['revert', 'engine'] },
    { title: 'Look at it', body: 'Do it', done: ['It works'], roles: ['owner-review', 'revert'] }] };
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'files', files: [plan] } } });
  const by = t => seen.find(x => x.title.replace(/ \[[^\]]+\]$/, '') === t);
  assert.equal(by('Undo it').roles?.includes('revert') ?? false, false);
  assert.ok(by('Look at it').roles.includes('owner-review'));
  assert.equal(seen.some(t => t.roles?.includes('revert')), false);
});
