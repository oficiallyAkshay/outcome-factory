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
import { withKey, titleKeys } from '../src/stage.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { rolesOf, isPickGated } from '../src/roles.mjs';
import { settle } from './fixtures/conductor-review.mjs';

const FINDINGS = [
  { key: 'no-security-policy', title: 'No SECURITY.md', problem: 'The repository has no SECURITY.md.', evidence: 'repo root' },
  { key: 'stale-pull-request', title: 'A stale pull request', problem: 'Pull request 105 is three weeks old.', evidence: 'pr 105' },
];
const OUT = { status: 'done', result: 'Two findings.', findings: FINDINGS };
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
  const filed = async () => { await settle(db, adapters, rules, 'OSS-1'); return db.tickets().filter(t => /^Fix the findings of /.test(t.title ?? '')).flatMap(h => db.children(h.id)).flatMap(g => db.children(g.id)); }; // the owner's picks wait for the conductor's review; a review with no plan files them beside the conductor: a top outcome, one outcome per repository, the fix tickets
  return { db, go, reported, filed, adapters };
}

test('rolesOf: the newest role link is the whole record; links off the role host are ignored', () => {
  const link = (roles, createdAt, at = 1) => ({ url: `https://nirman-role.invalid/1/abc?roles=${roles}&at=${at}`, createdAt });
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

test('the audit runbook is pick-gated without a role', async () => {
  const { db, go } = setup({ runbook: 'audit' });
  assert.equal((await go()).state, 'waiting');
  assert.ok(db.openQuestion('OSS-2'));
});

test('a role read that fails never lets findings pass unasked: the owner is asked', async () => {
  const { db, go } = setup({ tracker: db => ({ ...local({ db }), roles: async () => { throw new Error('linear down'); } }) });
  assert.equal((await go()).state, 'waiting');
  assert.ok(db.openQuestion('OSS-2'));
});

test('findings past the output cap still go to the owner', async () => {
  const big = { status: 'done', result: 'x', findings: [{ key: 'a-finding', title: 'T', problem: 'p'.repeat(5000), evidence: 'e' }] };
  const { db, go } = setup({ out: big, labels: ['role:audit-pick'], size: 500 });
  assert.equal((await go()).state, 'waiting');
  assert.equal(db.openQuestion('OSS-2').body.picks.length, 1);
});

test('the pick is filed once, as To Do tickets, in a fixing outcome beside the conductor, with its repository', async () => {
  const { db, go, filed } = setup({ labels: ['role:audit-pick'], repo: 'ensemble', out: { ...OUT, findings: [FINDINGS[0], { ...FINDINGS[1], repo: 'astra' }] } });
  await go();
  answer(db, 'OSS-2', { round: db.openQuestion('OSS-2').round, text: 'no-security-policy; stale-pull-request' });
  assert.equal((await go()).state, 'done');
  await filed();
  const head = db.tickets().find(t => /^Fix the findings of /.test(t.title ?? ''));
  assert.equal(head.parent ?? null, null, 'the top outcome sits beside the conductor, which is top level');
  // Two repositories: the audit-pick preference gives one outcome per repository under the one compound outcome.
  const groups = db.children(head.id);
  assert.deepEqual(groups.map(g => [g.parent, g.job, g.intent, g.repo]).sort(), [[head.id, 'review', 'open', 'astra'], [head.id, 'review', 'open', 'ensemble']]);
  const kids = groups.flatMap(g => db.children(g.id));
  assert.deepEqual(kids.map(k => [k.intent, k.repo]).sort(), [['open', 'astra'], ['open', 'ensemble']], 'the owner\'s pick is approval: the fix tickets are To Do');
  assert.equal(db.entries('OSS-1', 'made').length, 1, 'the compound head is recorded by its key on the conductor');
  assert.equal(db.entries(head.id, 'made').length, 2, 'each per-repository outcome is recorded by its key on the head');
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

test('an outbound-screen stop on a pick raises its own question and does not fail the run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-picks-'));
  const wordsFile = join(dir, 'words.txt');
  writeFileSync(wordsFile, 'secret project\n');
  const out = { status: 'done', result: 'x', findings: [{ key: 'leak', title: 'A leak', problem: 'The secret project name is in the docs.', evidence: 'docs' }] };
  const { db, go, filed } = setup({ out, labels: ['role:audit-pick'], rules: { screen: { wordsFile } } });
  await go();
  answer(db, 'OSS-2', { round: db.openQuestion('OSS-2').round, text: 'leak' });
  const res = await go();
  assert.equal(res.state, 'waiting', res.error);
  const q = db.openQuestion('OSS-2');
  assert.ok(q?.body.screen, 'the screen question is open');
  assert.equal((await filed()).length, 0);
  answer(db, 'OSS-2', { round: q.round, choice: 'Approve', text: '' });
  assert.equal((await go()).state, 'done');
  assert.equal((await filed()).length, 1);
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

test('Linear create files a pick in the Backlog state with its repo label', async () => {
  const f = fakeLinear();
  const t = linear({ apiKey: 'k', team: 'OSS', fetchImpl: f.fetchImpl });
  await t.create({ title: 'a-finding', body: 'text', parent: 'OSS-1', key: 'pick:OSS-2:1:a-finding', backlog: true, repo: 'ensemble' });
  const input = f.calls.find(c => /issueCreate/.test(c.query)).variables.input;
  assert.equal(input.stateId, 'st-backlog');
  assert.deepEqual(input.labelIds, ['label-repo:ensemble']);
});

test('Linear create refuses a Backlog filing when the team has no Backlog state', async () => {
  const f = fakeLinear({ states: [{ id: 'st-todo', name: 'Todo', type: 'unstarted' }] });
  const t = linear({ apiKey: 'k', team: 'OSS', fetchImpl: f.fetchImpl });
  await assert.rejects(t.create({ title: 'x', parent: 'OSS-1', key: 'k1', backlog: true }), /no Backlog state/);
  assert.equal(f.calls.some(c => /issueCreate/.test(c.query)), false, 'nothing was created');
});

test('Linear roles reads the role-record links of the issue', async () => {
  const f = fakeLinear({ attachments: [{ url: 'https://nirman-role.invalid/1/abc?roles=audit-pick,owner-review&at=1', createdAt: '2026-12-05T10:00:00Z' }, { url: 'https://github.com/o/r/pull/3', createdAt: '2026-12-06T10:00:00Z' }] });
  const t = linear({ apiKey: 'k', team: 'OSS', fetchImpl: f.fetchImpl });
  assert.deepEqual(await t.roles('OSS-2'), ['audit-pick', 'owner-review']);
});
