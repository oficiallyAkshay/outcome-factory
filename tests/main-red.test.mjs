// A red main repairs itself (src/main-red.mjs): rerun once, then one Urgent repair ticket; flaky tests counted; merges held while red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { github, rateGuard, MERGE_LATER } from '../adapters/github.mjs';
import { readMain, isRepair, REPAIR_ROLE, FLAKY, watchRequired, offRepos, offLine } from '../src/main-red.mjs';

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

// The required checks come from GitHub when no setting names one (OSS-4365).
const ruleOf = (...ctx) => ['rules/branches/main', [{ type: 'required_status_checks', parameters: { required_status_checks: ctx.map(context => ({ context })) } }]];
const runOf = (id, conclusion, name) => [`check_name=${name}`, { check_runs: [{ id, status: 'completed', conclusion, details_url: `https://example.invalid/o/r/actions/runs/${id}/job/9`, html_url: `https://example.invalid/o/r/actions/runs/${id}` }] }];
const noSetting = replies => { const f = fake([plenty, ...replies]); return { ...f, g: github({ repo: 'o/r', run: f.run, guard: rateGuard(), base: 'main' }) }; };

test('a repository with a rule on GitHub and no setting gets the hold and the repair', async () => {
  const f = noSetting([ruleOf('gate'), runOf(2, 'failure', 'gate'), ['commits/main', { sha: 'tip' }], head, ...tail]);
  assert.deepEqual(await f.g.requiredChecks(), ['gate']);
  assert.equal((await f.g.mainRun('tip')).conclusion, 'failure', 'the repair reads main');
  assert.equal(await f.g.armMerge(3), MERGE_LATER, 'the hold: a merge waits while main is red');
  assert.equal(await f.g.armMerge(3, undefined, { repair: true }), 'armed', 'the repair passes');
  assert.equal(f.calls.filter(c => c.includes('rules/branches/main')).length, 1, 'the answer is kept for a day');
  const t = rig(); // the controller side: a hub with no setting still feeds readMain
  t.h.requiredCheck = undefined; t.h.requiredChecks = async () => ['gate'];
  t.h.main = result('c1', 'failure');
  await readMain(t.ctx, event('c1'));
  assert.deepEqual(t.h.reruns, [100]);
});

test('classic branch protection names the checks when the rules name none, and the setting wins over both', async () => {
  const classic = noSetting([['rules/branches/main', []], ['protection/required_status_checks', { contexts: ['ci'], checks: [{ context: 'ci' }, { context: 'scan' }] }]]);
  assert.deepEqual(await classic.g.requiredChecks(), ['ci', 'scan']);
  const set = fake([plenty, ruleOf('other')]);
  assert.deepEqual(await github({ repo: 'o/r', run: set.run, guard: rateGuard(), requiredCheck: 'mine', base: 'main' }).requiredChecks(), ['mine']);
  assert.equal(set.calls.filter(c => c.includes('rules/')).length, 0, 'the setting is the whole answer');
});

test('a repository with two required checks is red when either fails and passes only when both passed', async () => {
  const at = (ci, scan) => noSetting([ruleOf('ci', 'scan'), runOf(...ci, 'ci'), runOf(...scan, 'scan'), ['commits/main', { sha: 'tip' }]]).g.mainRun('tip');
  assert.equal((await at([2, 'success'], [3, 'failure'])).conclusion, 'failure', 'the second fails');
  assert.equal((await at([2, 'failure'], [3, 'success'])).conclusion, 'failure', 'the first fails');
  assert.equal((await at([2, 'success'], [3, 'success'])).conclusion, 'success');
  const waiting = noSetting([ruleOf('ci', 'scan'), runOf(2, 'success', 'ci'), ['check_name=scan', { check_runs: [] }], ['commits/main', { sha: 'tip' }]]);
  assert.equal(await waiting.g.mainRun('tip'), null, 'one has not finished: no result');
  const red = noSetting([ruleOf('ci', 'scan'), runOf(2, 'success', 'ci'), runOf(3, 'failure', 'scan'), head, ...tail]);
  await assert.rejects(red.g.merge(3), e => e.mainRed && /scan is red on main/.test(e.message), 'a merge is held by the second check');
});

test('a merge reads all the required checks and no other', async () => {
  const roll = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'scan', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'extra', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const pr = ['pr view', { title: 't', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, statusCheckRollup: roll }];
  const f = noSetting([ruleOf('ci', 'scan'), pr, ...tail]);
  await assert.rejects(f.g.merge(3), e => e.notGreen && /are fail/.test(e.message), 'a failed required check holds the merge');
  const g = noSetting([ruleOf('ci'), pr, ...tail]);
  assert.equal((await g.g.checks(3)).state, 'pass', 'a check GitHub does not require is not read');
});

test('the status names each repository where the hold and the repair are off', async () => {
  const db = open(':memory:');
  const hubs = [{ slug: 'o/on', requiredRead: async () => ['gate'] }, { slug: 'o/off', requiredRead: async () => [] }, { slug: 'o/down', requiredRead: async () => { throw new Error('refused'); } }, { slug: 'o/zero', requiredCheck: undefined }];
  assert.deepEqual(await watchRequired(db, hubs), ['o/off', 'o/zero']);
  assert.deepEqual(offRepos(db), ['o/off', 'o/zero'], 'kept for the status command');
  assert.match(offLine(offRepos(db)), /off .*: o\/off, o\/zero/);
  assert.equal(offLine([]), null, 'nothing is named when every repository has a check');
});

// OSS-4422: a main that was red before the engine looked.
import { lookMain, redWhy } from '../src/main-red.mjs';

test('main red before the engine started: the first look files one repair ticket, and no second look files another', async () => {
  const { db, h, ctx, disarmed } = rig();
  h.main = result('c1', 'failure');
  const id = await lookMain({ ...ctx, first: true });
  assert.equal(repairs(db).length, 1);
  assert.equal(repairs(db)[0].id, id);
  assert.match(repairs(db)[0].body, /already failing on main/);
  assert.match(repairs(db)[0].body, /tests\/a\.test\.mjs > adds/);
  assert.deepEqual(disarmed, ['o/r']);
  assert.deepEqual(h.reruns, [], 'the red was there before: no rerun');
  await lookMain({ ...ctx, first: true });
  assert.equal(repairs(db).length, 1);
  h.main = result('c1', 'success');
  assert.equal(await lookMain({ ...ctx, first: true }), null, 'a green main files nothing');
});

test('a look is throttled, and a hand-filed ticket with the repair role is the repair: no second one is filed', async () => {
  const { db, h, ctx, at } = rig();
  db.upsertTicket({ id: 'T-9', source: 'test', job: 'build', intent: 'open', repo: 'r', roles: [REPAIR_ROLE] });
  h.main = result('c1', 'failure');
  assert.equal(await lookMain({ ...ctx, first: true }), 'T-9');
  assert.equal(repairs(db).length, 1, 'only the hand-filed one');
  assert.equal(JSON.parse(db.kv('mainred:o/r')).ticket, 'T-9', 'the red main record names it');
  // The event path adopts it too.
  db.upsertTicket({ id: 'T-9', source: 'test', intent: 'cancelled' });
  db.upsertTicket({ id: 'T-10', source: 'test', job: 'build', intent: 'open', repo: 'r', roles: [REPAIR_ROLE] });
  h.main = result('c2', 'failure', 200);
  await readMain(ctx, event('c2')); await readMain(ctx, event('c2', 2));
  assert.equal(JSON.parse(db.kv('mainred:o/r')).ticket, 'T-10');
  assert.equal(repairs(db).filter(t => t.intent !== 'cancelled').length, 1);
  // Throttle: a second look inside the gap reads nothing.
  let reads = 0; h.mainRun = async () => { reads++; return null; };
  at(11 * 60_000); await lookMain(ctx); await lookMain(ctx);
  assert.equal(reads, 1, 'one read in the gap');
  at(11 * 60_000); await lookMain(ctx);
  assert.equal(reads, 2);
});

test('a green pull request of a hand-filed repair ticket merges while main is red, and one with no role does not', async () => {
  const red = ['commits/main/check-runs', { check_runs: [{ id: 2, status: 'completed', conclusion: 'failure' }] }];
  const f = fake([plenty, head, red, ...tail]);
  const g = github({ repo: 'o/r', run: f.run, guard: rateGuard(), requiredCheck: 'gate' });
  const db = open(':memory:');
  db.upsertTicket({ id: 'H-1', source: 'test', job: 'build', intent: 'open', roles: [REPAIR_ROLE] });
  db.upsertTicket({ id: 'H-2', source: 'test', job: 'build', intent: 'open', roles: [] });
  assert.equal(isRepair(db.ticket('H-1')), true);
  assert.equal(isRepair(db.ticket('H-2')), false);
  assert.equal(await g.armMerge(3, undefined, { repair: isRepair(db.ticket('H-1')) }), 'armed');
  assert.equal(await g.armMerge(3, undefined, { repair: isRepair(db.ticket('H-2')) }), MERGE_LATER);
});

test('the reason of a held merge names the red main, since when and the repair ticket', async () => {
  const { db, h, ctx } = rig();
  assert.equal(redWhy(db, 'o/r'), null, 'main is not red');
  h.main = result('c1', 'failure');
  const id = await lookMain({ ...ctx, first: true });
  const why = redWhy(db, 'o/r');
  assert.match(why, /^main is red since \d{4}-\d\d-\d\d \d\d:\d\d UTC, the repair ticket is /);
  assert.ok(why.includes(id));
  h.main = result('c2', 'success', 300); await readMain(ctx, event('c2'));
  assert.equal(redWhy(db, 'o/r'), null, 'main passes again');
});

test('a pull request that failed on the same test as main is brought up to date once main passes; one that failed on another test is not', async () => {
  const { db, h, ctx } = rig();
  const updated = [], fails = { 11: ['tests/a.test.mjs > adds'], 12: ['tests/a.test.mjs > adds', 'tests/z.test.mjs > other'], 13: [] };
  Object.assign(h, { openPrs: async () => [11, 12, 13].map(number => ({ number, head: `of/T-${number}` })), failedTests: async n => fails[n].map(name => ({ name })), updateBranch: async n => updated.push(n) });
  h.main = result('c1', 'failure'); await readMain(ctx, event('c1')); await readMain(ctx, event('c1', 2));
  assert.deepEqual(updated, [], 'nothing while main is red');
  h.main = result('c2', 'success', 300); await readMain(ctx, event('c2'));
  assert.deepEqual(updated, [11], 'only the pull request that failed on main\'s test alone');
  await readMain(ctx, event('c2'));
  assert.deepEqual(updated, [11], 'once');
});

test('the controller looks at main once at its first tick: a main red before the engine started gets its repair ticket', async () => {
  const db = open(':memory:'), tracker = local({ db }), h = hub();
  const adapters = { tracker, agent: { run: async () => 'ok' }, github: h, githubs: [h], githubFor: () => h };
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks, adapters, rules: { repoInfo: { r: { github: 'o/r' } } } });
  h.main = result('c1', 'failure');
  await c.tick(); await c.settle();
  assert.equal(repairs(db).length, 1);
  await c.tick(); await c.settle();
  assert.equal(repairs(db).length, 1, 'one look at start, no polling');
});
