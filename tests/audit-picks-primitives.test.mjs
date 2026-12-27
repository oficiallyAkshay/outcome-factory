// The audit pick uses the engine's own primitives: the role record (not the text) marks a ticket as pick-gated, the findings
// go to the owner as a question (raise/ask, with its view), an answer is read once, and the picks are filed by the one filing
// path (fileChild) as Backlog tickets with the repository, under the conductor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, takeInstructions } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { screened } from '../src/engine.mjs';
import { GENERIC } from '../src/screen.mjs';
import { withKey, titleKeys } from '../src/stage.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { rolesOf, isPickGated } from '../src/roles.mjs';
import { settle } from './fixtures/conductor-review.mjs';

const FINDINGS = [
  { key: 'no-security-policy', title: 'No security policy', problem: 'The repository has no security policy.', evidence: 'repo root' },
  { key: 'stale-pull-request', title: 'A stale pull request', problem: 'Pull request 105 is three weeks old.', evidence: 'pr 105' },
];
const OUT = { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'Two findings.', findings: FINDINGS };
const RB = id => ({ id, steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] });

function setup({ out = OUT, labels = [], runbook = 'build', tracker, repo = 'ensemble', rules = {}, size } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'test', title: 'Conductor', job: 'review', intent: 'open', repo });
  db.upsertTicket({ id: 'OSS-2', source: 'test', title: 'Full audit', parent: 'OSS-1', job: 'build', intent: 'open', labels, repo });
  db.startRun({ id: 'OSS-2#1', ticket: 'OSS-2', job: 'build' });
  const adapters = { agent: { run: async () => out }, tracker: tracker?.(db) ?? local({ db }) };
  const reported = [];
  const code = { report: () => { reported.push(1); return 'ok'; } };
  const go = () => runJob(db, { run: 'OSS-2#1', runbook: RB(runbook), ticket: db.ticket('OSS-2'), adapters, code, rules, ...(size ? { cap: size } : {}) });
  const filed = async () => { await settle(db, adapters, rules, 'OSS-1'); return db.children('OSS-1').filter(t => t.id !== 'OSS-2'); }; // the owner's picks wait for the conductor's review; a review with no plan files them as fix tickets under the conductor itself
  return { db, go, reported, filed, adapters };
}

test('rolesOf: the newest role link is the whole record; links off the role host are ignored', () => {
  const link = (roles, createdAt, at = 1) => ({ url: `https://board-role.invalid/1/abc?roles=${roles}&at=${at}`, createdAt });
  assert.deepEqual(rolesOf([link('audit-pick', '2026-12-05T10:00:00Z'), link('audit-pick,owner-review', '2026-12-05T11:00:00Z')]), ['audit-pick', 'owner-review']);
  assert.deepEqual(rolesOf([link('audit-pick,owner-review', '2026-12-05T10:00:00Z'), link('', '2026-12-05T11:00:00Z')]), [], 'a newer link without a role ends it');
  assert.deepEqual(rolesOf([{ url: 'https://github.com/o/r/pull/1', createdAt: '2026-12-05T10:00:00Z' }]), []);
  assert.deepEqual(rolesOf([link('audit-pick', '2026-12-05T10:00:00Z', 5), link('owner-review', '2026-12-05T10:00:00Z', 9)]), ['owner-review'], 'at breaks a tie');
  assert.equal(isPickGated(['conductor', 'owner-review']), true);
  assert.equal(isPickGated(['conductor']), false);
});

test('a ticket with no role asks nothing, even when its result lists findings', async () => {
  const { db, go, reported } = setup({ labels: [] });
  const res = await go();
  assert.equal(res.state, 'done');
  assert.equal(db.openQuestion('OSS-2'), null);
  assert.equal(reported.length, 1);
});

test('the audit-pick role and the owner-review role each make the ticket pick-gated', async () => {
  for (const role of ['audit-pick', 'owner-review']) {
    const { db, go } = setup({ labels: [`role:${role}`] });
    assert.equal((await go()).state, 'waiting', role);
    assert.equal(db.openQuestion('OSS-2').body.multi, true);
  }
});

test('the audit runbook with ordinary findings asks the owner nothing, with no role', async () => {
  const ranked = { ...OUT, dropped: [], findings: FINDINGS.map((f, i) => ({ ...f, rank: i + 1 })) };
  const { db, go } = setup({ runbook: 'audit', out: ranked });
  assert.equal((await go()).state, 'done');
  assert.equal(db.openQuestion('OSS-2'), null);
});

test('the audit runbook on a ticket with the audit-pick role is still pick-gated', async () => {
  const { db, go } = setup({ runbook: 'audit', labels: ['role:audit-pick'] });
  assert.equal((await go()).state, 'waiting');
  assert.ok(db.openQuestion('OSS-2'));
});

test('a role read that fails never lets findings pass unasked: the owner is asked', async () => {
  const { db, go } = setup({ tracker: db => ({ ...local({ db }), roles: async () => { throw new Error('linear down'); } }) });
  assert.equal((await go()).state, 'waiting');
  assert.ok(db.openQuestion('OSS-2'));
});

test('findings past the output cap still go to the owner', async () => {
  const big = { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', findings: [{ key: 'a-finding', title: 'T', problem: 'p'.repeat(5000), evidence: 'e' }] };
  const { db, go } = setup({ out: big, labels: ['role:audit-pick'], size: 500 });
  assert.equal((await go()).state, 'waiting');
  assert.equal(db.openQuestion('OSS-2').body.picks.length, 1);
});

test('the pick is filed once, as To Do tickets under the conductor itself, with its repository', async () => {
  const { db, go, filed } = setup({ labels: ['role:audit-pick'], repo: 'ensemble', out: { ...OUT, findings: [FINDINGS[0], { ...FINDINGS[1], repo: 'other-repo' }] } });
  await go();
  answer(db, 'OSS-2', { round: db.openQuestion('OSS-2').round, text: 'no-security-policy; stale-pull-request' });
  assert.equal((await go()).state, 'done');
  const kids = await filed();
  assert.equal(db.tickets().filter(t => /^Fix the findings of /.test(t.title ?? '')).length, 0, 'no fix outcome');
  assert.deepEqual(kids.map(k => [k.parent, k.intent, k.repo]).sort(), [['OSS-1', 'open', 'ensemble'], ['OSS-1', 'open', 'other-repo']], 'the owner\'s pick is approval: the fix tickets are To Do, each with its repository');
  assert.equal(db.entries('OSS-1', 'made').length, 2, 'each fix ticket is recorded by its key on the conductor');
  await filed();
  assert.equal((await filed()).length, 2, 'filed once');
});

test('an answer that names no finding asks again and files nothing', async () => {
  const { db, go, filed } = setup({ labels: ['role:audit-pick'] });
  await go();
  const first = db.openQuestion('OSS-2').round;
  answer(db, 'OSS-2', { round: first, text: 'all of them please' });
  const res = await go();
  assert.equal(res.state, 'waiting');
  assert.equal((await filed()).length, 0);
  const again = db.openQuestion('OSS-2');
  assert.ok(again && again.round > first, 'a new round is open');
  assert.match(again.body.body, /did not match/);
  assert.ok(!again.body.text.endsWith('...'), 'the title is whole');
  answer(db, 'OSS-2', { round: again.round, text: 'stale-pull-request' });
  assert.equal((await go()).state, 'done');
  const titles = (await filed()).map(k => k.title);
  assert.deepEqual(titles.map(t => withKey(t, null)), ['A stale pull request'], 'the title is the finding sentence, not its key');
  assert.ok(titles.every(t => titleKeys(t).length === 1), 'engine filing puts its one line key in the title');
});

test('"Something else" with no words asks again', async () => {
  const { db, go, filed } = setup({ labels: ['role:audit-pick'] });
  await go();
  answer(db, 'OSS-2', { round: db.openQuestion('OSS-2').round, choice: 'Something else', text: '' });
  assert.equal((await go()).state, 'waiting');
  assert.equal((await filed()).length, 0);
});

test('the answer is not handed to a later agent step as an instruction', async () => {
  const { db, go } = setup({ labels: ['role:audit-pick'] });
  await go();
  answer(db, 'OSS-2', { round: db.openQuestion('OSS-2').round, text: 'stale-pull-request' });
  await go();
  assert.deepEqual(takeInstructions(db, 'OSS-2', 'OSS-2#1', 'build/make'), []);
});

test('a private word in a pick for a public tracker is filed as the generic phrase, with no question', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-picks-'));
  const wordsFile = join(dir, 'words.txt');
  writeFileSync(wordsFile, 'secret project\n');
  const out = { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', findings: [{ key: 'leak', title: 'A leak', problem: 'The secret project name is in the docs.', evidence: 'docs' }] };
  const rules = { screen: { wordsFile } };
  const { db, go, filed } = setup({ out, labels: ['role:audit-pick'], rules, tracker: d => screened({ tracker: local({ db: d }) }, { screen: rules.screen, db: d }).tracker });
  await go();
  answer(db, 'OSS-2', { round: db.openQuestion('OSS-2').round, text: 'leak' });
  assert.equal((await go()).state, 'done');
  assert.equal(db.openQuestion('OSS-2'), null, 'no screen question');
  const [t, ...more] = await filed();
  assert.equal(more.length, 0);
  assert.doesNotMatch(`${t.title}\n${t.body}`, /secret project/i);
  assert.match(t.body, new RegExp(GENERIC));
});

// ---- The Linear adapter -------------------------------------------------------------------------------------------
function fakeLinear({ states = [{ id: 'st-backlog', name: 'Backlog', type: 'backlog' }, { id: 'st-todo', name: 'Todo', type: 'unstarted' }], attachments = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const q = body.query, v = body.variables;
    let data;
    if (/teams\(/.test(q)) data = { teams: { nodes: [{ id: 'team-1' }] } };
    else if (/workflowStates/.test(q)) data = { workflowStates: { nodes: states } };
    else if (/issueLabels\(/.test(q)) data = { issueLabels: { nodes: [{ id: `label-${v.n}` }] } };
    else if (/attachments/.test(q)) data = { issue: { attachments: { nodes: attachments } } };
    else if (/issueCreate/.test(q)) data = { issueCreate: { issue: { id: v.input.id, identifier: 'OSS-9' } } };
    else if (/issue\(id:\$id\)\{id\}/.test(q)) data = { issue: { id: `uuid-${v.id}` } };
    else if (/issue\(id:\$id\)\{id identifier/.test(q)) data = { issue: { id: 'uuid-9', identifier: 'OSS-9', title: 'T', sortOrder: -1, updatedAt: '2026-12-09T00:00:00.000Z', state: { name: 'Backlog', type: 'backlog' }, parent: { identifier: 'OSS-1' }, project: null, labels: { nodes: [{ name: 'repo:ensemble' }] }, children: { nodes: [] }, inverseRelations: { nodes: [] } } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) });
  };
  return { fetchImpl, calls };
}

test('Linear create files every ticket in To Do, never Backlog, with its repo label', async () => {
  const f = fakeLinear();
  const t = linear({ apiKey: 'k', team: 'OSS', fetchImpl: f.fetchImpl });
  await t.create({ title: 'a-finding', body: 'text', parent: 'OSS-1', key: 'pick:OSS-2:1:a-finding', backlog: true, repo: 'ensemble' });
  const input = f.calls.find(c => /issueCreate/.test(c.query)).variables.input;
  assert.equal(input.stateId, 'st-todo');
  assert.deepEqual(input.labelIds, ['label-repo:ensemble']);
});

test('Linear roles reads the role-record links of the issue', async () => {
  const f = fakeLinear({ attachments: [{ url: 'https://board-role.invalid/1/abc?roles=audit-pick,owner-review&at=1', createdAt: '2026-12-05T10:00:00Z' }, { url: 'https://github.com/o/r/pull/3', createdAt: '2026-12-06T10:00:00Z' }] });
  const t = linear({ apiKey: 'k', team: 'OSS', fetchImpl: f.fetchImpl });
  assert.deepEqual(await t.roles('OSS-2'), ['audit-pick', 'owner-review']);
});
