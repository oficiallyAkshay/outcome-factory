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

test('an issue labeled for-of is read, run and closed; an issue without the label never reaches the board', async () => {
  const b = board();
  b.api.add({ title: 'Fix the typo', body: 'In the README.', labels: ['for-of'] });
  b.api.add({ title: 'Someday: a dark theme' });
  for (let k = 0; k < 4; k++) await b.turn();
  assert.deepEqual(b.ran, ['GH-1']);
  assert.equal(b.db.ticket('GH-1').stage, 'done');
  assert.deepEqual([b.api.find(1).state, b.api.find(1).stateReason], ['CLOSED', 'COMPLETED']);
  assert.ok(!b.db.ticket('GH-2'), 'an issue without the label is no ticket');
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
  // Taking the label off an outcome the engine holds parks it: a stop sign on its tree.
  const db = open();
  db.upsertTicket({ id: 'GH-1', source: 'github-issues' });
  api.setStatus(1, 'Open');
  const parked = (await t.pull(db)).find(e => e.ticket === 'GH-1').payload;
  assert.deepEqual([parked.intent, parked.signed], ['held', true]);
});

test('closed as completed is done, as not planned or duplicate is cancelled', async () => {
  const api = fakeGithubIssues();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl });
  for (const s of ['Ready', 'Open', 'Closed', 'Not planned', 'Duplicate']) api.setStatus(api.add({ title: s }).number, s);
  const db = open();
  for (const n of [4, 5]) db.upsertTicket({ id: `GH-${n}`, source: 'github-issues' }); // a whole read skips cancelled ones the engine never held
  for (const n of [1, 2, 3]) db.upsertTicket({ id: `GH-${n}`, source: 'github-issues' });
  const intents = (await t.pull(db)).map(e => e.payload.intent);
  assert.deepEqual(intents, ['open', 'held', 'closed', 'cancelled', 'cancelled']);
});

test('a stop posts its reason as a comment and closes the issue as not planned; the pull never asks for comments', async () => {
  const b = board();
  b.api.add({ title: 'Do a thing', labels: ['for-of'] });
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

test('the sub-issues of a labeled issue come in with it and get the label; one the engine parked stays parked', async () => {
  const b = board();
  b.api.add({ title: 'Parent: a goal', body: '## Done when\n\n- [ ] it works' });
  b.api.add({ title: 'Child', parent: 1 });
  b.api.add({ title: 'Not ours' });
  assert.deepEqual([...await b.tracker.pull(b.db)], [], 'no label, nothing'); // the array also carries commit()
  b.api.find(1).labels.push('for-of'); // the label goes on the parent only; the child does not change
  b.api.find(1).updatedAt = '2027-01-01T00:00:00.000Z';
  const events = await b.tracker.pull(b.db);
  assert.deepEqual(events.map(e => [e.ticket, e.payload.intent, e.payload.parent]).sort(), [['GH-1', 'open', null], ['GH-2', 'open', 'GH-1']]); // the child's older change comes first
  assert.ok(b.api.find(2).labels.includes('for-of'));
  events.commit();
  b.api.setStatus(2, 'Open'); // the owner takes the label off the child
  assert.equal((await b.tracker.pull(b.db)).find(e => e.ticket === 'GH-2').payload.intent, 'held');
  assert.ok(!b.api.find(2).labels.includes('for-of'), 'not labeled again');
});

test('a labeled sub-issue of an unlabeled issue stands alone', async () => {
  const api = fakeGithubIssues(), db = open();
  const t = githubIssues({ apiKey: 'k', repo: 'o/r', fetchImpl: api.fetchImpl });
  api.add({ title: 'Not ours' });
  api.add({ title: 'Ours', labels: ['for-of'], parent: 1 });
  assert.deepEqual((await t.pull(db)).map(e => [e.ticket, e.payload.parent, e.payload.outcome]), [['GH-2', null, 'GH-2']]);
});

test('with no key set, the GitHub CLI token signs each call, asked for again after ten minutes', async () => {
  const api = fakeGithubIssues(), sent = [];
  let t = 1_000, n = 0;
  const tracker = githubIssues({ apiKey: '', repo: 'o/r', now: () => t, tokenImpl: () => `gh-${++n}`,
    fetchImpl: (url, init) => { sent.push(init.headers.authorization); return api.fetchImpl(url, init); } });
  await tracker.pull(); await tracker.pull();
  t += 11 * 60_000;
  await tracker.pull();
  assert.deepEqual(sent, ['bearer gh-1', 'bearer gh-1', 'bearer gh-2']);
});

test('with one repository configured, an issue with no repo: label is built there', async () => {
  const api = fakeGithubIssues();
  api.add({ title: 'Fix it', labels: ['for-of'] });
  const e = await buildEngine({ adapters: { tracker: { kind: 'github-issues', repo: 'o/r', apiKey: 'k', fetchImpl: api.fetchImpl }, repos: { app: { github: 'o/r', path: '/nonexistent' } } }, db: '/nonexistent/x.db', runbooks: {} });
  assert.equal((await e.adapters.tracker.pull())[0].payload.repo, 'app');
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
