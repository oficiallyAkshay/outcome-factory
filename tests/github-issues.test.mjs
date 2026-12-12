// The GitHub Issues tracker, end to end against a fake GitHub API: only an issue labeled `ready` starts; it is read, run and
// closed. Parents are sub-issues, blockers are "blocked by" links, and the engine's words go out as comments that are never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('an issue labeled ready is read, run and closed; an issue without the label is never started', async () => {
  const b = board();
  b.api.add({ title: 'Fix the typo', body: 'In the README.', labels: ['ready'] });
  b.api.add({ title: 'Someday: a dark theme' });
  for (let k = 0; k < 4; k++) await b.turn();
  assert.deepEqual(b.ran, ['GH-1']);
  assert.equal(b.db.ticket('GH-1').stage, 'done');
  assert.deepEqual([b.api.find(1).state, b.api.find(1).stateReason], ['CLOSED', 'COMPLETED']);
  assert.equal(b.db.ticket('GH-2').intent, 'held');
  assert.deepEqual(b.db.runsOf('GH-2'), [], 'never started');
  assert.equal(b.api.find(2).state, 'OPEN', 'never written');
  b.api.setStatus(2, 'Ready'); // a person adds the label
  for (let k = 0; k < 3; k++) await b.turn();
  assert.deepEqual(b.ran, ['GH-1', 'GH-2']);
  assert.equal(b.api.find(2).state, 'CLOSED');
});

test('a sub-issue names its parent and a blocked-by link names its blocker; a parent is an outcome reviewed, never built', async () => {
  const api = fakeGithubIssues();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl });
  api.add({ title: 'Parent: a goal', labels: ['ready'] });
  api.add({ title: 'Blocker', labels: ['ready'], parent: 1 });
  const c = api.add({ title: 'Child', labels: ['ready', 'repo:app'], parent: 1 });
  c.blockedBy.push(2);
  api.setStatus(2, 'Closed');
  const by = Object.fromEntries((await t.pull()).map(e => [e.ticket, e.payload]));
  assert.deepEqual([by['GH-1'].job, by['GH-1'].parent, by['GH-1'].outcome], ['review', null, 'GH-1']);
  assert.deepEqual([by['GH-3'].parent, by['GH-3'].outcome, by['GH-3'].blockers, by['GH-3'].closedBlockers, by['GH-3'].repo, by['GH-3'].job], ['GH-1', 'GH-1', ['GH-2'], ['GH-2'], 'app', 'build']);
  // An open outcome without the label is parked: a stop sign on its tree.
  api.setStatus(1, 'Open');
  assert.equal((await t.pull()).find(e => e.ticket === 'GH-1').payload.signed, true);
});

test('closed as completed is done, as not planned or duplicate is cancelled', async () => {
  const api = fakeGithubIssues();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl });
  for (const s of ['Ready', 'Open', 'Closed', 'Not planned', 'Duplicate']) api.setStatus(api.add({ title: s }).number, s);
  const db = open();
  for (const n of [4, 5]) db.upsertTicket({ id: `GH-${n}`, source: 'github-issues' }); // a whole read skips cancelled ones the engine never held
  const intents = (await t.pull(db)).map(e => e.payload.intent);
  assert.deepEqual(intents, ['open', 'held', 'closed', 'cancelled', 'cancelled']);
});

test('a stop posts its reason as a comment and closes the issue as not planned; the pull never asks for comments', async () => {
  const b = board();
  b.api.add({ title: 'Do a thing', labels: ['ready'] });
  b.db.upsertTicket({ id: 'GH-1', source: 'github-issues', job: 'build', intent: 'open' });
  b.db.addEntry({ ticket: 'GH-1', kind: 'finding', body: { error: 'the build broke', kind: 'fatal' } });
  b.db.addEntry({ ticket: 'GH-1', kind: 'stage', body: { stage: 'stopped' } });
  await b.tracker.push(b.db); await b.tracker.push(b.db);
  const said = b.api.find(1).comments.map(c => c.body);
  assert.equal(said.filter(x => /stopped work on this ticket \(fatal\): the build broke/.test(x)).length, 1, 'posted once');
  assert.match(said[0], /^<!-- outcome-factory:[0-9a-f-]+ -->\n\[outcome-factory\] /);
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
  const tracker = { kind: 'github-issues', repo: 'o/r', team: 'GH', readyLabel: 'ready' };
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
