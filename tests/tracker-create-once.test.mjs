// A retried create or comment in the Jira and GitHub Issues adapters finds its earlier result first; Jira reads `created`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jira } from '../adapters/tracker/jira.mjs';
import { githubIssues } from '../adapters/tracker/github-issues.mjs';

const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'x-ratelimit-remaining': '1000' } });

function fakeJira({ failOnce }) {
  const issues = new Map(), comments = [], posts = [], props = {};
  let n = 0, failed = false;
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname.replace('/rest/api/3', ''), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : null;
    if (method === 'POST' && path === '/issue') { posts.push('issue'); const key = `P-${++n}`; issues.set(key, { key, fields: { ...body.fields, status: { name: 'To Do', statusCategory: { key: 'new' } }, created: '2026-01-02T03:04:05.000+0000' } }); return reply({ key }); }
    if (method === 'POST' && path === '/search/jql') { const l = /labels = "([^"]+)"/.exec(body.jql)?.[1]; return reply({ issues: [...issues.values()].filter(i => i.fields.labels?.includes(l)), isLast: true }); }
    if (method === 'GET' && path.endsWith('/comment')) return reply({ comments });
    if (method === 'GET' && path.startsWith('/issue/P-')) { const [, key] = /\/issue\/(P-\d+)/.exec(path); const i = issues.get(key); return i ? reply({ ...i, properties: { 'outcome-factory.comments': props[key] } }) : reply({}, 404); }
    if (method === 'POST' && path.endsWith('/comment')) { posts.push('comment'); const c = { id: String(comments.length + 1), body: body.body }; comments.push(c); return reply(c); }
    if (method === 'PUT' && path.includes('/comment/')) { comments.find(c => path.endsWith(`/${c.id}`)).body = body.body; return reply({}); }
    if (method === 'PUT' && path.includes('/properties/')) { if (failOnce && !failed) { failed = true; return reply({ errorMessages: ['boom'] }, 500); } props[path.split('/')[2]] = body; return reply({}); }
    return reply({});
  };
  return { fetchImpl, posts, issues };
}
const tracker = f => jira({ apiKey: 'k', site: 'x.example.net', team: 'P', fetchImpl: f.fetchImpl });

test('a Jira create retried after a fault past the post files no second issue', async () => {
  const f = fakeJira({});
  const t = tracker(f);
  const a = await t.create({ title: 'T', body: 'b', key: 'goal:1' });
  const b = await t.create({ title: 'T', body: 'b', key: 'goal:1' });
  assert.equal(f.posts.filter(p => p === 'issue').length, 1);
  assert.equal(a.id, b.id);
});

test('a Jira comment whose property write failed is edited, not posted again, on retry', async () => {
  const f = fakeJira({ failOnce: true });
  const t = tracker(f);
  await t.create({ title: 'T', key: 'k' });
  await assert.rejects(t.comment('P-1', 'hello', 'q1'));
  await t.comment('P-1', 'hello', 'q1');
  assert.equal(f.posts.filter(p => p === 'comment').length, 1);
});

test('a Jira issue keeps its real created time', () => {
  const t = tracker(fakeJira({}));
  const got = t.toTicket({ key: 'P-1', fields: { summary: 's', created: '2026-01-02T03:04:05.000+0000', status: { name: 'To Do', statusCategory: { key: 'new' } } } });
  assert.equal(got.created, Date.parse('2026-01-02T03:04:05.000+0000'));
});

test('the Jira search asks for the created field', async () => {
  let asked;
  const t = jira({ apiKey: 'k', site: 'x.example.net', team: 'P', fetchImpl: async (u, i) => { asked = JSON.parse(i.body).fields; return reply({ issues: [], isLast: true }); } });
  await t.pull(null);
  assert.ok(asked.includes('created'));
});

test('a GitHub create retried after a fault past the create files no second issue', async () => {
  const issues = [], creates = [];
  const fetchImpl = async (u, init) => {
    const { query, variables } = JSON.parse(init.body);
    if (/createIssue/.test(query)) { creates.push(1); issues.unshift({ number: creates.length, body: variables.i.body, id: `n${creates.length}`, title: variables.i.title, state: 'OPEN', labels: { nodes: [] } }); return reply({ data: { createIssue: { issue: { number: creates.length } } } }); }
    if (/issues\(first:30/.test(query)) return reply({ data: { repository: { issues: { nodes: issues } } } });
    if (/issue\(number/.test(query)) return reply({ data: { repository: { issue: issues.find(i => i.number === variables.n) } } });
    if (/label\(name/.test(query)) return reply({ data: { repository: { label: { id: 'L' } } } });
    if (/repository\(owner:\$o,name:\$r\)\{id\}/.test(query)) return reply({ data: { repository: { id: 'R' } } });
    return reply({ data: {} });
  };
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl });
  const a = await t.create({ title: 'T', body: 'b', key: 'goal:1' });
  const b = await t.create({ title: 'T', body: 'b', key: 'goal:1' });
  assert.equal(creates.length, 1);
  assert.equal(a.id, b.id);
});
