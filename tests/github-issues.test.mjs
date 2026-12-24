// The GitHub Issues tracker, end to end against a fake GitHub API: only an issue labeled `for-of` starts; an unlabeled one never enters the board; it is read, run and
// closed. Parents are sub-issues, blockers are "blocked by" links, and the engine's words go out as comments that are never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { pullAndTick } from '../src/intake.mjs';
import { buildEngine } from '../src/engine.mjs';
import { validate, SCHEMAS } from '../src/schema.mjs';
import { githubIssues } from '../adapters/tracker/github-issues.mjs';
import { fakeGithubIssues } from './fixtures/fake-github-issues.mjs';

function board() {
  const api = fakeGithubIssues(), db = open();
  const tracker = githubIssues({ apiKey: 'test-key', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl, pushFrom: 'start' });
  const ran = [];
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'work' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 2 }], slots: 2, runbooks, adapters: { tracker },
    code: { work: ({ ticket }) => { ran.push(ticket.id); return 1; } } });
  const turn = async () => { await pullAndTick({ cfg: {}, db, adapters: { tracker }, ctl }, { warn: () => {} }); await ctl.settle(); await tracker.push(db); };
  return { api, db, tracker, ran, turn };
}

test('an issue labeled for-of is read, run and closed; an issue without the label never becomes a ticket', async () => {
  const b = board();
  b.api.add({ title: 'Fix the typo', body: 'In the README.', labels: ['for-of'] });
  b.api.add({ title: 'Someday: a dark theme' });
  for (let k = 0; k < 4; k++) await b.turn();
  assert.deepEqual(b.ran, ['GH-1']);
  assert.equal(b.db.ticket('GH-1').stage, 'done');
  assert.deepEqual([b.api.find(1).state, b.api.find(1).stateReason], ['CLOSED', 'COMPLETED']);
  assert.ok(!b.db.ticket('GH-2'), 'never a ticket');
  assert.equal(b.api.find(2).state, 'OPEN', 'never written');
  b.api.setStatus(2, 'Ready'); // a person adds the label
  for (let k = 0; k < 3; k++) await b.turn();
  assert.deepEqual(b.ran, ['GH-1', 'GH-2']);
  assert.equal(b.api.find(2).state, 'CLOSED');
});

test('a sub-issue names its parent and a blocked-by link names its blocker; a parent is an outcome reviewed, never built', async () => {
  const api = fakeGithubIssues();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl });
  api.add({ title: 'Parent: a goal', labels: ['for-of'] });
  api.add({ title: 'Blocker', labels: ['for-of'], parent: 1 });
  const c = api.add({ title: 'Child', labels: ['for-of', 'repo:app'], parent: 1 });
  c.blockedBy.push(2);
  api.setStatus(2, 'Closed');
  const by = Object.fromEntries((await t.pull()).map(e => [e.ticket, e.payload]));
  assert.deepEqual([by['GH-1'].job, by['GH-1'].parent, by['GH-1'].outcome], ['review', null, 'GH-1']);
  assert.deepEqual([by['GH-3'].parent, by['GH-3'].outcome, by['GH-3'].blockers, by['GH-3'].closedBlockers, by['GH-3'].repo, by['GH-3'].job], ['GH-1', 'GH-1', ['GH-2'], ['GH-2'], 'app', 'build']);
  // An unlabeled sub-issue of a labeled outcome enters the board, held until it has the label; an unlabeled one elsewhere does not.
  api.add({ title: 'Child a person filed', parent: 1 });
  api.add({ title: 'Loose idea' });
  const more = Object.fromEntries((await t.pull()).map(e => [e.ticket, e.payload]));
  assert.equal(more['GH-4'].intent, 'held');
  assert.equal(more['GH-5'], undefined);
  // An open outcome without the label is parked: a stop sign on its tree.
  api.setStatus(1, 'Open');
  const db = open(); db.upsertTicket({ id: 'GH-1', source: 'github-issues' }); // the engine holds it
  assert.equal((await t.pull(db)).find(e => e.ticket === 'GH-1').payload.signed, true);
});

test('removing the label parks a ticket the engine holds; it stays on the board and is still read', async () => {
  const api = fakeGithubIssues(), db = open();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl: api.fetchImpl });
  api.add({ title: 'Later: a dark theme', labels: ['for-of'] });
  const first = (await t.pull(db)).find(e => e.ticket === 'GH-1');
  assert.equal(first.payload.intent, 'open');
  db.upsertTicket({ id: 'GH-1', source: 'github-issues' }); // the engine holds it
  api.setStatus(1, 'Open'); // a person takes the label off
  api.find(1).labels.push('stream:ui');
  const after = (await t.pull(db)).find(e => e.ticket === 'GH-1');
  assert.equal(after?.payload.intent, 'held', 'parked, not dropped');
  assert.ok(after.payload.labels.includes('stream:ui'), 'still read');
});

test('a renamed label is the one that admits and starts an issue, and the engine files with it', async () => {
  const api = fakeGithubIssues({ label: 'agent-go' });
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl: api.fetchImpl, readyLabel: 'agent-go' });
  api.add({ title: 'A', labels: ['agent-go'] });
  api.add({ title: 'B', labels: ['for-of'] });
  assert.deepEqual((await t.pull()).map(e => [e.ticket, e.payload.intent]), [['GH-1', 'open']]);
  const made = await t.create({ title: 'C', key: 'k:c' });
  assert.ok(api.find(made.id).labels.includes('agent-go'));
});

test('closed as completed is done, as not planned or duplicate is cancelled', async () => {
  const api = fakeGithubIssues();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl });
  for (const s of ['Ready', 'Open', 'Closed', 'Not planned', 'Duplicate']) api.setStatus(api.add({ title: s }).number, s);
  const db = open();
  for (const n of [2, 3, 4, 5]) db.upsertTicket({ id: `GH-${n}`, source: 'github-issues' }); // a whole read skips unlabeled ones the engine never held
  const intents = (await t.pull(db)).map(e => e.payload.intent);
  assert.deepEqual(intents, ['open', 'held', 'closed', 'cancelled', 'cancelled']);
});

test('a stop because a run failed posts its reason as a comment and leaves the issue open; a person\'s cancel closes it as not planned; the pull never asks for comments', async () => {
  const b = board();
  b.api.add({ title: 'Do a thing', labels: ['for-of'] });
  b.db.upsertTicket({ id: 'GH-1', source: 'github-issues', job: 'build', intent: 'open' });
  b.db.addEntry({ ticket: 'GH-1', kind: 'finding', body: { error: 'the build broke', kind: 'fatal', step: 'build' } });
  b.db.addEntry({ ticket: 'GH-1', kind: 'stage', body: { stage: 'stopped', cause: 'failed' } });
  await b.tracker.push(b.db); await b.tracker.push(b.db);
  const said = b.api.find(1).comments.map(c => c.body);
  assert.equal(said.filter(x => /stopped work on this ticket \(fatal\): the step build failed: the build broke/.test(x)).length, 1, 'posted once');
  assert.match(said[0], /^<!-- outcome-factory:[0-9a-f-]+ -->\n\[outcome-factory\] /);
  assert.notEqual(b.api.find(1).stateReason, 'NOT_PLANNED', 'a failed run keeps the issue as it is');
  b.db.addEntry({ ticket: 'GH-1', kind: 'stage', body: { stage: 'stopped', cause: 'person', by: 'answer:GH-1:1' } });
  await b.tracker.push(b.db);
  assert.equal(b.api.find(1).stateReason, 'NOT_PLANNED');
  assert.ok(!b.api.calls.some(q => /issues\(/.test(q) && /comments/.test(q)), 'no pull reads a comment');
});

test('a rate limit answer sets the retry time from the reset header, which GitHub sends in seconds', async () => {
  const api = fakeGithubIssues();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl: api.fetchImpl, now: () => 1_000 });
  api.limit(120_000);
  assert.equal((await t.pull().catch(e => e)).retryAt, 120_000);
});

test('the config takes kind github-issues with a repository, and the engine builds the adapter from it', async () => {
  const tracker = { kind: 'github-issues', repo: 'o/r', team: 'GH', readyLabel: 'for-of' };
  assert.deepEqual(validate(SCHEMAS.config, { adapters: { tracker } }).filter(e => /tracker/.test(e.path)), []);
  const e = await buildEngine({ adapters: { tracker }, db: '/nonexistent/x.db', runbooks: {} });
  assert.equal(e.adapters.tracker.name, 'github-issues');
});

test('setRepo leaves one repo: label, and roles come from role: labels', async () => {
  const api = fakeGithubIssues();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl: api.fetchImpl });
  const made = await t.create({ title: 'A', body: 'Work.', key: 'k:a', repo: 'web', roles: ['audit-pick'] });
  await t.setRepo(made.id, 'app');
  assert.deepEqual(api.find(made.id).labels.filter(l => l.startsWith('repo:')), ['repo:app']);
  assert.deepEqual(await t.roles(made.id), ['audit-pick']);
  await assert.rejects(t.setRepo('GH-99', 'app'), /no issue GH-99/);
});

test('with no GITHUB_TOKEN, the adapter reads and writes issues with the token of the gh sign-in', async t => {
  const bin = mkdtempSync(join(tmpdir(), 'of-gh-'));
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\n[ "$1 $2" = "auth token" ] && echo gho_madeUpToken && exit 0\nexit 1\n');
  chmodSync(join(bin, 'gh'), 0o755);
  const was = { token: process.env.GITHUB_TOKEN, path: process.env.PATH };
  delete process.env.GITHUB_TOKEN;
  process.env.PATH = `${bin}:${was.path}`;
  t.after(() => { process.env.PATH = was.path; if (was.token !== undefined) process.env.GITHUB_TOKEN = was.token; });
  const api = fakeGithubIssues(), auth = [];
  const fetchImpl = (url, init) => { auth.push(init.headers.authorization); return api.fetchImpl(url, init); };
  api.add({ title: 'Fix the typo', labels: ['for-of'] });
  const tracker = githubIssues({ repo: 'o/r', fetchImpl });
  assert.equal((await tracker.read('GH-1')).title, 'Fix the typo');
  await tracker.comment('GH-1', 'Started.', 'k1');
  assert.ok(auth.length >= 2);
  assert.ok(auth.every(a => a === 'bearer gho_madeUpToken'), auth.join(', '));
});

test('with no key and no gh sign-in, a call fails with the fix', async () => {
  const tracker = githubIssues({ apiKey: '', repo: 'o/r', fetchImpl: fakeGithubIssues().fetchImpl, tokenOf: () => '' });
  await assert.rejects(tracker.read('GH-1'), /gh auth login/);
});

test('with one repository configured, a ticket with no repo: label is built in it', () => {
  const one = githubIssues({ apiKey: 'k', repo: 'o/r', repos: ['app'] });
  assert.equal(one.toTicket({ number: 3, title: 'Fix it', state: 'OPEN', labels: { nodes: [{ name: 'for-of' }] } }).repo, 'app');
  const two = githubIssues({ apiKey: 'k', repo: 'o/r', repos: ['app', 'site'] });
  assert.equal(two.toTicket({ number: 3, title: 'Fix it', state: 'OPEN', labels: { nodes: [{ name: 'for-of' }] } }).repo, undefined);
});
