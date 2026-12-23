// A red main repairs itself (src/main-red.mjs): rerun once, then one Urgent repair ticket; flaky tests counted; merges held while red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { github, rateGuard, MERGE_LATER } from '../adapters/github.mjs';
import { readMain, isRepair, REPAIR_ROLE, FLAKY } from '../src/main-red.mjs';

const DAY = 86_400_000;
// A fake hub: the newest required-check result on main is whatever `main` holds; it records the reruns.
function hub(over = {}) {
  const h = { slug: 'o/r', requiredCheck: 'gate', main: null, reruns: [], tests: ['tests/a.test.mjs > adds'],
    async mainRun(sha) { return this.main && (!sha || sha === this.main.sha) ? this.main : null; },
    async rerunMain(run) { this.reruns.push(run); },
    async runFailures() { return { tests: this.tests, log: 'line 1\nAssertionError: boom' }; },
    async lastPassed() { return 'p0'; },
    async mergesSince() { return [{ sha: 's1', number: 41, title: 'Change a', branch: 'of/T-41' }, { sha: 's2', number: 42, title: 'Change b', branch: 'feature' }]; },
    ...over };
  return h;
}
const result = (sha, conclusion, run = 100) => ({ sha, base: 'main', conclusion, run, url: `https://example.invalid/o/r/actions/runs/${run}` });
const event = (sha, attempt = 1) => ({ type: 'check.finished', payload: { repo: 'o/r', sha, attempt, branch: 'main', prs: [] } });
const rig = () => {
  const db = open(':memory:'), tracker = local({ db }), h = hub(), disarmed = [];
  let t = 1_000_000;
  const ctx = { db, hub: h, tracker, repoKey: 'r', now: () => t, disarm: async slug => disarmed.push(slug) };
  return { db, h, ctx, disarmed, at: ms => { t += ms; } };
};
const repairs = db => db.tickets().filter(isRepair);

test('main that fails twice gives one Urgent repair ticket with the failed tests and the merges since the last pass', async () => {
  const { db, h, ctx, disarmed } = rig();
  h.main = result('c1', 'failure');
  await readMain(ctx, event('c1'));
  assert.deepEqual(h.reruns, [100], 'the failed jobs run again once');
  assert.equal(repairs(db).length, 0, 'no ticket after the first failure');
  assert.deepEqual(disarmed, ['o/r'], 'the automatic merge comes off while main is red');
  await readMain(ctx, event('c1')); // the same first run read again: no second rerun, no ticket
  assert.deepEqual(h.reruns, [100]);
  assert.equal(repairs(db).length, 0);
  h.main = result('c1', 'failure', 100);
  await readMain(ctx, event('c1', 2));
  const [t] = repairs(db);
  assert.equal(repairs(db).length, 1);
  assert.equal(t.priority, 1, 'Urgent');
  assert.ok(t.roles.includes(REPAIR_ROLE));
  assert.match(t.body, /tests\/a\.test\.mjs > adds/);
  assert.match(t.body, /AssertionError: boom/);
  assert.match(t.body, /Last commit that passed: p0/);
  assert.match(t.body, /pull request 41: Change a \(ticket T-41\)/);
  assert.match(t.body, /pull request 42: Change b/);
  assert.match(t.body, /Never turn a test off/);
  // A new failure joins the open ticket: still one.
  h.main = result('c2', 'failure', 200);
  await readMain(ctx, event('c2'));
  await readMain(ctx, event('c2', 2));
  assert.equal(repairs(db).length, 1);
  assert.deepEqual(disarmed, ['o/r'], 'taken off once while red');
});

test('a failure that passes on its rerun gives no ticket and is recorded as flaky; the third in 7 days gives one', async () => {
  const { db, h, ctx, at } = rig();
  const flake = async (sha, run) => {
    h.main = result(sha, 'failure', run); await readMain(ctx, event(sha));
    h.main = result(sha, 'success', run); await readMain(ctx, event(sha, 2));
  };
  await flake('c1', 1); await flake('c2', 2);
  assert.equal(repairs(db).length, 0);
  const kept = JSON.parse(db.kv('mainred:o/r'));
  assert.equal(kept.flaky.length, 2);
  assert.match(kept.flaky[0].url, /actions\/runs\/1$/, 'the link to the run');
  assert.equal(kept.red, false, 'main passes again');
  at(FLAKY.days * DAY - 1000);
  await flake('c3', 3);
  const [t] = repairs(db);
  assert.equal(repairs(db).length, 1, 'the third flaky pass in 7 days files the repair');
  assert.match(t.body, /3 times in 7 days/);
  assert.match(t.body, /runs\/1\b/);
});

test('flaky passes more than 7 days apart do not add up', async () => {
  const { db, h, ctx, at } = rig();
  for (const [i, sha] of ['c1', 'c2', 'c3'].entries()) {
    h.main = result(sha, 'failure', i + 1); await readMain(ctx, event(sha));
    h.main = result(sha, 'success', i + 1); await readMain(ctx, event(sha, 2));
    at(4 * DAY);
  }
  assert.equal(repairs(db).length, 0);
});

test('a cancelled run, a pull request run and a stale run are no result', async () => {
  const { db, h, ctx } = rig();
  h.main = null; // mainRun answers null for a cancelled run or a commit that is not the tip
  await readMain(ctx, event('c1'));
  await readMain(ctx, { type: 'check.finished', payload: { repo: 'o/r', sha: 'c1', prs: [7] } });
  assert.deepEqual(h.reruns, []);
  assert.equal(db.kv('mainred:o/r'), null);
});

test('when main passes before the build starts the repair ticket closes itself; one with a build is left', async () => {
  const { db, h, ctx } = rig();
  h.main = result('c1', 'failure'); await readMain(ctx, event('c1')); await readMain(ctx, event('c1', 2));
  const [t] = repairs(db);
  h.main = result('c2', 'success', 300); await readMain(ctx, event('c2'));
  assert.equal(db.ticket(t.id).intent, 'cancelled');
  h.main = result('c3', 'failure', 400); await readMain(ctx, event('c3')); await readMain(ctx, event('c3', 2));
  const [u] = repairs(db).filter(x => x.intent !== 'cancelled');
  db.startRun({ id: `${u.id}#1`, ticket: u.id, job: 'build' });
  h.main = result('c4', 'success', 500); await readMain(ctx, event('c4'));
  assert.notEqual(db.ticket(u.id).intent, 'cancelled');
});

test('the controller reads a finished check on main: only the repair keeps its armed merge off the hold, and the others come off', async () => {
  const db = open(':memory:'), tracker = local({ db }), h = hub(), disarmed = [];
  h.disarmMerge = async n => disarmed.push(n);
  db.upsertTicket({ id: 'T-2', source: 'test', job: 'build', intent: 'open', repo: 'r' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build' });
  db.setPr('T-2#1', 7);
  db.setStep('T-2#1', 'build/arm', 'done', 'armed');
  db.upsertTicket({ id: 'T-3', source: 'test', job: 'build', intent: 'open', repo: 'r', roles: [REPAIR_ROLE] });
  db.startRun({ id: 'T-3#1', ticket: 'T-3', job: 'build' });
  db.setPr('T-3#1', 8);
  db.setStep('T-3#1', 'build/arm', 'done', 'armed');
  const adapters = { tracker, agent: { run: async () => 'ok' }, github: h, githubs: [h], githubFor: () => h };
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks, adapters, rules: { repoInfo: { r: { github: 'o/r' } } } });
  h.main = result('c1', 'failure');
  db.addEvent({ key: 'github:o/r:run:100:1', source: 'github', type: 'check.finished', payload: { repo: 'o/r', sha: 'c1', attempt: 1, branch: 'main', prs: [] } });
  await c.tick(); await c.settle();
  assert.deepEqual(disarmed, [7], 'the repair ticket keeps its merge armed');
  assert.equal(db.step('T-2#1', 'build/arm').output, MERGE_LATER, 'its merge wait arms it again once main passes');
  assert.deepEqual(h.reruns, [100]);
});

// The adapter: the hold on a merge while main is red, and the repair that passes it.
function fake(replies) {
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    for (const [m, r] of replies) if (line.includes(m)) return typeof r === 'string' ? r : JSON.stringify(r);
    return '';
  };
  return { run, calls };
}
const plenty = ['api rate_limit', { resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } }];
const head = ['pr view', { title: 't', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] }];
const tail = [['rev-parse --verify refs/heads/b', 'abc\n']];

test('the repair is the one pull request that merges while main is red', async () => {
  const red = ['commits/main/check-runs', { check_runs: [{ id: 2, status: 'completed', conclusion: 'failure' }] }];
  const f = fake([plenty, head, red, ...tail]);
  const g = github({ repo: 'o/r', run: f.run, guard: rateGuard(), requiredCheck: 'gate' });
  assert.equal(await g.armMerge(3), MERGE_LATER, 'any other pull request waits');
  assert.equal(await g.armMerge(3, undefined, { repair: true }), 'armed', 'the repair arms');
  assert.ok(f.calls.some(c => c.includes('pr merge 3 --auto')));
});

test('mainRun reads the required check at the tip of main: a cancelled run and a commit that is not the tip are no result', async () => {
  const runs = list => fake([plenty, ['check-runs', { check_runs: list }], ['commits/main', { sha: 'tip' }]]);
  const mk = f => github({ repo: 'o/r', run: f.run, guard: rateGuard(), requiredCheck: 'gate', base: 'main' });
  const bad = { id: 3, status: 'completed', conclusion: 'failure', details_url: 'https://example.invalid/o/r/actions/runs/55/job/9', html_url: 'https://example.invalid/o/r/actions/runs/55' };
  assert.deepEqual(await mk(runs([bad])).mainRun('tip'), { sha: 'tip', base: 'main', conclusion: 'failure', run: '55', url: bad.html_url });
  assert.equal(await mk(runs([bad])).mainRun('older'), null);
  assert.equal(await mk(runs([{ ...bad, id: 4, conclusion: 'cancelled' }])).mainRun('tip'), null, 'only a cancelled run: no result');
  assert.equal((await mk(runs([bad, { ...bad, id: 4, conclusion: 'cancelled' }])).mainRun('tip')).conclusion, 'failure', 'the cancelled run is skipped, the finished one before it counts');
});
