import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { recordPull, ticketOfPull } from '../src/pull-record.mjs';
import { settleStrays } from '../src/strays.mjs';
import { githubHook, prEvent } from '../adapters/github.mjs';
import { builtins } from '../src/steps.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { landNews, landingFault } from '../src/landing.mjs';

const REPO = 'acme/app';
const board = () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'tracker', job: 'build', intent: 'open' });
  return db;
};
// A branch with no ticket number in it: only the record can say whose it is.
const merged = { action: 'closed', repository: { full_name: REPO }, pull_request: { number: 7, merged: true, merged_at: '2026-12-24T10:00:00Z', merge_commit_sha: 'abc', title: 'Work', head: { ref: 'of/zz9' }, html_url: 'u' } };
const finished = { action: 'completed', repository: { full_name: REPO }, workflow_run: { id: 5, name: 'ci', conclusion: 'success', head_branch: 'of/zz9', display_title: 'Work', head_sha: 'abc', updated_at: '2026-12-24T10:00:00Z', pull_requests: [{ number: 7 }] } };
const hook = (db, kind, body) => githubHook({ ticketFor: ticketOfPull(db, 'of/') }).event(body, { headers: { 'x-github-event': kind } });

test('a merge on a branch with no ticket number reaches its ticket through the record', () => {
  const db = board();
  assert.equal(hook(db, 'pull_request', merged).ticket, 'zz9', 'without the record the old reading takes the rest of the branch name: the wrong ticket');
  recordPull(db, { ticket: 'T-1', repo: REPO, branch: 'of/zz9', number: 7 });
  assert.equal(hook(db, 'pull_request', merged).ticket, 'T-1');
});

test('a finished check on a branch with no ticket number reaches its ticket through the record', () => {
  const db = board();
  assert.equal(hook(db, 'workflow_run', finished).ticket, 'of/zz9'.slice(3), 'the old reading takes the rest of the branch name');
  recordPull(db, { ticket: 'T-1', repo: REPO, branch: 'other/x', number: 7 });
  assert.equal(hook(db, 'workflow_run', finished).ticket, 'T-1', 'the record wins, found by the pull request number');
});

test('a pull request opened before the record still reaches its ticket by its branch name or title', () => {
  const db = board();
  const old = { ...merged, pull_request: { ...merged.pull_request, head: { ref: 'of/T-1' } } };
  assert.equal(hook(db, 'pull_request', old).ticket, 'T-1');
  const byTitle = { ...merged, pull_request: { ...merged.pull_request, head: { ref: 'feature/x' }, title: 'Fix T-1 fault' } };
  assert.equal(hook(db, 'pull_request', byTitle).ticket, 'T-1');
});

test('the poll builds its merge events with the same lookup, so it agrees with the webhook', () => {
  const db = board();
  recordPull(db, { ticket: 'T-1', repo: REPO, branch: 'of/zz9', number: 7 });
  const polled = prEvent(REPO, merged.pull_request, ticketOfPull(db, 'of/'));
  assert.equal(polled.ticket, 'T-1');
  assert.equal(polled.key, hook(db, 'pull_request', merged).key);
});

test('a stray on a branch with no ticket number is settled by its record, and an unknown one raises one alarm', async () => {
  const db = board();
  const closed = [];
  const hub = { slug: REPO, async openPrs() { return [{ number: 7, head: 'of/zz9' }, { number: 8, head: 'of/qq1' }]; }, async closePr(n) { closed.push(n); } };
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' }); // live
  recordPull(db, { ticket: 'T-1', repo: REPO, branch: 'of/zz9', number: 7 });
  await settleStrays(db, [hub]);
  assert.deepEqual(closed, [8], 'the recorded pull request belongs to a live run and stays');
  assert.equal(db.alarmed(`pull-unmatched:${REPO}#8`).count, 1);
  assert.equal(db.alarmed(`pull-unmatched:${REPO}#7`).count, 0, 'a matched one raises nothing');
  await settleStrays(db, [hub]);
  assert.equal(db.alarmed(`pull-unmatched:${REPO}#8`).count, 2, 'the same alarm repeats, never a second one');
});

test('the engine writes the record when the landing check finds the pull request the agent opened', async () => {
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'of/zz9', head: 'h' };
  const { waits } = builtins({ github: { slug: REPO, findPr: async () => ({ number: 41 }), pr: async () => pr } });
  const db = board();
  const ctx = { db, run: 'T-1#1', ticket: db.ticket('T-1'), outputs: { make: { branch: 'of/zz9' } }, step: {} };
  await assert.rejects(waits['github.pr.merged'](ctx), e => e.landing === 'green'); // not merged yet: back to its agent
  assert.equal(db.pr('T-1#1'), 41);
  assert.equal(ticketOfPull(db, 'zz/')('whatever', 'no id', { repo: REPO, number: 41 }), 'T-1');
});

// The pull request was closed and opened again, then its check passed on the same commit, before any look of the landing wrote a record.
test('a check on an engine digest branch with no record reaches its ticket by the digest', () => {
  const db = board();
  const branch = branchFor('T-1');
  const run = { ...finished, workflow_run: { ...finished.workflow_run, head_branch: branch, pull_requests: [] } };
  assert.equal(hook(db, 'workflow_run', run).ticket, 'T-1');
  assert.equal(hook(db, 'workflow_run', { ...run, workflow_run: { ...run.workflow_run, head_branch: 'of/b-000000000000' } }).ticket, null, 'a digest of no ticket stays unmatched');
});

test('a check that passed after a close and a reopen is news for the waiting landing of its commit, and an older commit is not', () => {
  const db = board();
  const branch = branchFor('T-1');
  const run = { ...finished, workflow_run: { ...finished.workflow_run, head_branch: branch, head_sha: 'h1', pull_requests: [] } };
  const ev = hook(db, 'workflow_run', run);
  db.addEvent({ key: ev.key, source: 'github', type: ev.type, ticket: ev.ticket, payload: ev.payload });
  assert.equal(landNews(db, 'T-1', { since: 0, head: 'h1' }), true);
  assert.equal(landNews(db, 'T-1', { since: 0, head: 'h2' }), false, 'a run of an older commit says nothing');
});

test('a red landing names the jobs cut at their time limit', () => {
  const state = { on: 'red', pr: 49, branch: 'b', p: { head: 'h', checks: { failing: ['ci'], pending: [], cut: [{ name: 'test (a)', minutes: 15 }, { name: 'test (b)', minutes: 15 }] } } };
  const err = landingFault(state, { text: 'x' });
  assert.match(err.sendBack, /cancelled at their time limit.*test \(a\) \(after 15 minutes\), test \(b\) \(after 15 minutes\)/);
  assert.doesNotMatch(landingFault({ ...state, p: { ...state.p, checks: { failing: ['ci'], pending: [] } } }, { text: 'x' }).sendBack, /time limit/);
});
