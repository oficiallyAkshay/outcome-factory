// A red main repairs itself (src/main-red.mjs): rerun once, then one Urgent repair ticket; flaky tests counted; merges held while red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { github as realGithub, MERGE_LATER, useKernel } from '../adapters/github.mjs';
import { readMain, answerText, withLead, wantsCulprit, isRepair, REPAIR_ROLE, FLAKY, watchRequired, offRepos, offLine } from '../src/main-red.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const DAY = 86_400_000;
// A fake hub: the newest required-check result on main is whatever `main` holds; it records the reruns.
function hub(over = {}) {
  const h = { slug: 'o/r', requiredCheck: 'gate', main: null, reruns: [], tests: ['tests/a.test.mjs > adds'],
    async mainRun() { return this.main; },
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
  h.main = null; // mainRun answers null when no commit has a finished run that is not cancelled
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
  const red = ['commits/tip/check-runs', { check_runs: [{ id: 2, status: 'completed', conclusion: 'failure' }] }], tipList = ['commits?sha=main', [{ sha: 'tip' }]];
  const f = fake([plenty, head, tipList, red, ...tail]);
  const g = github({ repo: 'o/r', run: f.run, requiredCheck: 'gate' });
  assert.equal(await g.armMerge(3), MERGE_LATER, 'any other pull request waits');
  assert.equal(await g.armMerge(3, undefined, { repair: true }), 'armed', 'the repair arms');
  assert.ok(f.calls.some(c => c.includes('pr merge 3 --auto')));
});

// The commits of a branch, newest first, and the check runs of each (one reply per commit).
const history = (shas, runsBy) => fake([plenty, ['commits?sha=main', shas.map(sha => ({ sha }))], ...shas.map(sha => [`commits/${sha}/check-runs`, { check_runs: runsBy[sha] ?? [] }])]);
const mkg = f => github({ repo: 'o/r', run: f.run, requiredCheck: 'gate', base: 'main' });
const bad = { id: 3, name: 'gate', status: 'completed', conclusion: 'failure', details_url: 'https://example.invalid/o/r/actions/runs/55/job/9', html_url: 'https://example.invalid/o/r/actions/runs/55' };
const good = { ...bad, id: 9, conclusion: 'success' };
const waiting = { ...bad, id: 8, status: 'in_progress', conclusion: null };

test('mainRun reads the newest finished result: newer commits that wait, run or were cancelled are passed over', async () => {
  assert.deepEqual(await mkg(history(['tip'], { tip: [bad] })).mainRun(), { sha: 'tip', base: 'main', tip: 'tip', conclusion: 'failure', name: 'gate', run: '55', id: 3, url: bad.html_url });
  assert.equal(await mkg(history(['tip'], { tip: [{ ...bad, id: 4, conclusion: 'cancelled' }] })).mainRun(), null, 'only a cancelled run: no result');
  assert.equal((await mkg(history(['tip'], { tip: [bad, { ...bad, id: 4, conclusion: 'cancelled' }] })).mainRun()).conclusion, 'failure', 'the cancelled run is skipped, the finished one before it counts');
  const r = await mkg(history(['n3', 'n2', 'old'], { n3: [waiting], n2: [{ ...bad, id: 4, conclusion: 'cancelled' }], old: [bad] })).mainRun();
  assert.deepEqual([r.sha, r.tip, r.conclusion], ['old', 'n3', 'failure'], 'a failure that finished after newer commits arrived is the result');
  const p = await mkg(history(['n2', 'n1', 'old'], { n2: [waiting], n1: [good], old: [bad] })).mainRun();
  assert.deepEqual([p.sha, p.conclusion], ['n1', 'success'], 'a newer commit that passed decides over an older failure');
  assert.equal(await mkg(history(['n1', 'n2'], { n1: [waiting] })).mainRun(), null, 'no finished result in the list: unknown');
});

// The required checks come from GitHub when no setting names one (OSS-4365).
const ruleOf = (...ctx) => ['rules/branches/main', [{ type: 'required_status_checks', parameters: { required_status_checks: ctx.map(context => ({ context })) } }]];
const runOf = (id, conclusion, name) => [`check_name=${name}`, { check_runs: [{ id, status: 'completed', conclusion, details_url: `https://example.invalid/o/r/actions/runs/${id}/job/9`, html_url: `https://example.invalid/o/r/actions/runs/${id}` }] }];
// With two required checks the commit's whole list is read, once.
const bothRuns = (...runs) => ['check-runs?per_page=100', { check_runs: runs.map(([id, conclusion, name]) => ({ name, ...runOf(id, conclusion, name)[1].check_runs[0] })) }];
const noSetting = replies => { const f = fake([plenty, ...replies]); return { ...f, g: github({ repo: 'o/r', run: f.run, base: 'main' }) }; };

test('a repository with a rule on GitHub and no setting gets the hold and the repair', async () => {
  const f = noSetting([ruleOf('gate'), ['commits?sha=main', [{ sha: 'tip' }]], runOf(2, 'failure', 'gate'), head, ...tail]);
  assert.deepEqual(await f.g.requiredChecks(), ['gate']);
  assert.equal((await f.g.mainRun()).conclusion, 'failure', 'the repair reads main');
  const rules = () => f.calls.filter(c => c.includes('rules/branches/main')).length;
  assert.equal(rules(), 1, 'the answer is kept for a day');
  assert.equal(await f.g.armMerge(3), MERGE_LATER, 'the hold: a merge waits while main is red');
  assert.equal(await f.g.armMerge(3, undefined, { repair: true }), 'armed', 'the repair passes');
  assert.equal(rules(), 3, 'each merge reads the rules itself, never the kept ones');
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
  assert.deepEqual(await github({ repo: 'o/r', run: set.run, requiredCheck: 'mine', base: 'main' }).requiredChecks(), ['mine']);
  assert.equal(set.calls.filter(c => c.includes('rules/')).length, 0, 'the setting is the whole answer');
});

test('a repository with two required checks is red when either fails and passes only when both passed', async () => {
  const at = (ci, scan) => noSetting([ruleOf('ci', 'scan'), ['commits?sha=main', [{ sha: 'tip' }]], bothRuns([...ci, 'ci'], [...scan, 'scan'])]).g.mainRun();
  assert.equal((await at([2, 'success'], [3, 'failure'])).conclusion, 'failure', 'the second fails');
  assert.equal((await at([2, 'failure'], [3, 'success'])).conclusion, 'failure', 'the first fails');
  assert.equal((await at([2, 'success'], [3, 'success'])).conclusion, 'success');
  const unfinished = noSetting([ruleOf('ci', 'scan'), ['commits?sha=main', [{ sha: 'tip' }]], bothRuns([2, 'success', 'ci'])]);
  assert.equal(await unfinished.g.mainRun(), null, 'one has not finished: no result');
  const red = noSetting([ruleOf('ci', 'scan'), ['commits?sha=main', [{ sha: 'tip' }]], bothRuns([2, 'success', 'ci'], [3, 'failure', 'scan']), ['pr view', { title: 't', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, statusCheckRollup: ['ci', 'scan'].map(name => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'SUCCESS' })) }], head, ...tail]);
  await assert.rejects(red.g.merge(3), e => e.mainRed && /scan is red on main/.test(e.message), 'a merge is held by the second check');
});

test('a commit with many required checks is read once, not once for each check', async () => {
  const names = ['ci', 'scan', 'lint', 'types'];
  const f = noSetting([ruleOf(...names), ['commits?sha=main', [{ sha: 'tip' }]], bothRuns(...names.map((n, i) => [i + 2, 'success', n]), [9, 'failure', 'extra'])]);
  assert.equal((await f.g.mainRun()).conclusion, 'success', 'a check that is not required does not count');
  assert.equal(f.calls.filter(c => c.includes('/check-runs?')).length, 1);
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
  const red = ['commits/tip/check-runs', { check_runs: [{ id: 2, status: 'completed', conclusion: 'failure' }] }], tipList = ['commits?sha=main', [{ sha: 'tip' }]];
  const f = fake([plenty, head, tipList, red, ...tail]);
  const g = github({ repo: 'o/r', run: f.run, requiredCheck: 'gate' });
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

// OSS-4734: main is judged by its newest finished result, though newer commits are still waiting.
const withId = (r, id) => ({ ...r, id });
const adapterHub = (g, reruns = []) => ({ ...g, rerunMain: async r => reruns.push(r), runFailures: async () => ({ tests: ['tests/a.test.mjs > adds'], log: 'boom' }), lastPassed: async () => 'p0', mergesSince: async () => [] });

test('a gate run that fails after a newer commit arrived files the repair and takes the automatic merge off; the merge waits until a newer commit passes', async () => {
  const { db, ctx, disarmed } = rig(), reruns = [];
  const runs = { n1: [waiting], a: [bad] };
  const f = history(['n1', 'a'], runs);
  const g = mkg(f);
  ctx.hub = adapterHub(g, reruns);
  await readMain(ctx, event('a'));
  assert.deepEqual(reruns, ['55'], 'a failed run is acted on although a newer commit is waiting');
  assert.deepEqual(disarmed, ['o/r'], 'the automatic merge comes off');
  await readMain(ctx, event('a', 2));
  assert.equal(repairs(db).length, 0, 'the same result read again: no second rerun');
  runs.a.push({ ...bad, id: 12 }); // the rerun failed too
  await readMain(ctx, event('a', 2));
  assert.equal(repairs(db).length, 1, 'filed');
  // The hold: a commit newer than the failed one that waits, runs or was cancelled does not lift it.
  const held = async newer => { const x = fake([plenty, head, ['commits?sha=main', [{ sha: 'n1' }, { sha: 'a' }]], ['commits/n1/check-runs', { check_runs: newer }], ['commits/a/check-runs', { check_runs: [bad] }], ...tail]); return mkg(x).armMerge(3); };
  assert.equal(await held([waiting]), MERGE_LATER, 'waiting');
  assert.equal(await held([{ ...waiting, status: 'queued' }]), MERGE_LATER, 'queued');
  assert.equal(await held([{ ...bad, id: 20, conclusion: 'cancelled' }]), MERGE_LATER, 'cancelled');
  assert.equal(await held([good]), 'armed', 'a newer commit passed');
});

test('a passing rerun of the failed commit ends the hold and closes the repair ticket; a passing rerun of an older commit leaves main red', async () => {
  const { db, h, ctx } = rig();
  h.main = withId(result('b', 'failure', 5), 5); await readMain(ctx, event('b')); await readMain(ctx, event('b', 2));
  assert.equal(repairs(db).length, 0, 'still the first failure: the rerun is waiting');
  h.main = withId(result('b', 'failure', 6), 6); await readMain(ctx, event('b', 2));
  const [t] = repairs(db);
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, true);
  h.main = withId(result('b', 'failure', 6), 6); // a rerun of an older commit passes: main still fails on b
  await readMain(ctx, event('a'));
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, true, 'main stays red');
  assert.notEqual(db.ticket(t.id).intent, 'cancelled');
  db.startRun({ id: `${t.id}#1`, ticket: t.id, job: 'build' }); // a build started, no pull request yet
  h.main = withId(result('b', 'success', 7), 7); await readMain(ctx, event('b', 3));
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, false);
  assert.equal(db.ticket(t.id).intent, 'cancelled', 'closed although a build had started');
  assert.match(JSON.stringify(db.entries(t.id, 'finding')), /did not repeat on a rerun/);
});

test('a repair whose build has an open pull request stays open when a rerun of the failed commit passes', async () => {
  const { db, h, ctx } = rig();
  h.openPrs = async () => [{ number: 9 }];
  h.main = withId(result('b', 'failure', 5), 5); await readMain(ctx, event('b'));
  h.main = withId(result('b', 'failure', 6), 6); await readMain(ctx, event('b', 2));
  const [t] = repairs(db);
  db.startRun({ id: `${t.id}#1`, ticket: t.id, job: 'build' }); db.setPr(`${t.id}#1`, 9);
  h.main = withId(result('b', 'success', 7), 7); await readMain(ctx, event('b', 3));
  assert.notEqual(db.ticket(t.id).intent, 'cancelled', 'its pull request merges as any other');
});

test('a cancelled rerun is no answer, and a failure on a newer commit after it files one repair ticket', async () => {
  const { db, h, ctx } = rig();
  h.main = withId(result('a', 'failure', 1), 1); await readMain(ctx, event('a'));
  assert.deepEqual(h.reruns, [1]);
  await readMain(ctx, event('a', 2)); // the rerun ended cancelled: the newest finished result is still the first failure
  assert.equal(repairs(db).length, 0);
  assert.deepEqual(h.reruns, [1]);
  h.main = withId(result('b', 'failure', 2), 2); await readMain(ctx, event('b'));
  assert.equal(repairs(db).length, 1, 'the failure on the newer commit is the second failure');
  assert.deepEqual(h.reruns, [1], 'no other rerun');
  await readMain(ctx, event('b'));
  assert.equal(repairs(db).length, 1, 'the same event twice: one ticket');
});

test('a failed run older than the latest passing commit holds nothing and files nothing, on its event and at a fresh start', async () => {
  const { db, h, ctx, disarmed } = rig();
  h.main = withId(result('n1', 'success', 9), 9);
  await readMain(ctx, event('a')); // a late event of the older failed commit
  assert.equal(db.kv('mainred:o/r'), null);
  assert.deepEqual([h.reruns, disarmed, repairs(db).length], [[], [], 0]);
  const g = mkg(history(['n1', 'a'], { n1: [good], a: [bad] })), reruns = [];
  const real = adapterHub(g, reruns);
  assert.equal(await lookMain({ ...ctx, hub: real, first: true }), null);
  assert.deepEqual([reruns, disarmed, repairs(db).length], [[], [], 0]);
});

// ---- the culprit answer (OSS-4736) ----
const SHA = n => String(n).repeat(40).slice(0, 40);
const culpritEvent = { type: 'check.finished', payload: { repo: 'o/r', name: 'culprit', sha: 'd0', attempt: 1, branch: 'main', prs: [] } };
const answer = (over = {}) => ({ failed: 'c1', culprit: SHA(2), pull: 42, check: 'test', url: 'https://example.invalid/o/r/actions/runs/900', pr: { number: 42, title: 'Change b', branch: 'of/T-42' }, ...over });
const fail2 = async (ctx, h, sha = 'c1', run = 100) => { h.main = result(sha, 'failure', run); await readMain(ctx, event(sha)); await readMain(ctx, event(sha, 2)); };

test('three merges, two runs cancelled, the third failed: the answer naming the second starts the repair ticket with its pull request and ticket', async () => {
  const { db, h, ctx } = rig();
  h.mergesSince = async () => [{ sha: SHA(1), number: 41, title: 'Change a', branch: 'of/T-41' }, { sha: SHA(2), number: 42, title: 'Change b', branch: 'of/T-42' }, { sha: SHA(3), number: 43, title: 'Change c', branch: 'of/T-43' }];
  h.culpritAnswer = async () => answer();
  await fail2(ctx, h);
  const [t] = repairs(db);
  assert.equal(t.body.split('\n\n')[0], `Broken by: pull request 42, commit ${SHA(2)}, ticket T-42. Fix or revert that merge first.`);
  assert.match(t.body, /Merges since then:/, 'the rest of the text is kept below it');
  assert.equal(repairs(db).length, 1);
});

test('a failure answered "did not repeat" puts that, with the run link, on the ticket', async () => {
  const { db, h, ctx } = rig();
  h.culpritAnswer = async () => answer({ culprit: 'did not repeat', pull: null, pr: null });
  await fail2(ctx, h);
  assert.equal(repairs(db)[0].body.split('\n\n')[0], 'The failure did not repeat: https://example.invalid/o/r/actions/runs/900.');
});

test('an answer that arrives after filing is written once, also when the run is read twice; a newer failure\'s answer replaces it', async () => {
  const { db, h, ctx } = rig();
  let given = null, reads = 0;
  h.culpritAnswer = async sha => { reads++; return given && given.failed === sha ? given : null; };
  await fail2(ctx, h);
  const before = repairs(db)[0].body;
  assert.match(before, /^The required check failed on main/, 'filed at once, with no answer');
  assert.ok(wantsCulprit(db, 'o/r'), 'the poll asks for the culprit runs');
  given = answer();
  const writes = []; const real = ctx.tracker.updateBody; ctx.tracker.updateBody = async (id, b) => { writes.push(b); return real(id, b); };
  await readMain(ctx, culpritEvent); await readMain(ctx, culpritEvent);
  assert.equal(writes.length, 1, 'written once');
  assert.ok(repairs(db)[0].body.startsWith('Broken by: pull request 42'));
  assert.equal(repairs(db)[0].body.split('Broken by:').length, 2, 'one paragraph');
  // A newer failed commit: its answer replaces the paragraph, and the old answer is not read back.
  await fail2(ctx, h, 'c2', 200);
  given = answer({ failed: 'c2', culprit: SHA(5), pull: 50, pr: { number: 50, title: 'Change e', branch: 'of/T-50' } });
  await readMain(ctx, culpritEvent);
  const body = repairs(db)[0].body;
  assert.equal(body.split('Broken by:').length, 2);
  assert.ok(body.startsWith(`Broken by: pull request 50, commit ${SHA(5)}, ticket T-50.`));
  assert.ok(reads >= 3);
});

test('a culprit run that gave no answer is named; a repository with no culprit workflow, and a read that fails, keep today\'s text and the filing', async () => {
  const none = rig();
  none.h.culpritAnswer = async () => ({ none: true, url: 'https://example.invalid/o/r/actions/runs/901' });
  await fail2(none.ctx, none.h);
  assert.equal(repairs(none.db)[0].body.split('\n\n')[0], 'The culprit run gave no answer: https://example.invalid/o/r/actions/runs/901.');
  const bare = rig(); // the hub has no culprit workflow: the read gives nothing
  bare.h.culpritAnswer = async () => null;
  await fail2(bare.ctx, bare.h);
  assert.match(repairs(bare.db)[0].body, /^The required check failed on main/);
  const old = rig(); // a hub with no such read at all
  await fail2(old.ctx, old.h);
  assert.match(repairs(old.db)[0].body, /^The required check failed on main/);
  const broken = rig();
  broken.h.culpritAnswer = async () => { throw new Error('HTTP 502'); };
  await fail2(broken.ctx, broken.h);
  assert.equal(repairs(broken.db).length, 1, 'the filing is not stopped');
  assert.match(repairs(broken.db)[0].body, /^The required check failed on main/);
});

test('the answer paragraph is built from the answer, and replaces only an earlier answer paragraph', () => {
  assert.equal(answerText(answer({ pr: null, pull: null })).text, `Broken by: commit ${SHA(2)}. Fix or revert that merge first.`);
  assert.equal(withLead('Lead\n\nRest', 'New'), 'New\n\nLead\n\nRest');
  assert.equal(withLead('Broken by: x.\n\nRest', 'New'), 'New\n\nRest');
});

test('the hub reads the culprit answer from the run named for the failed commit, and nothing when there is no workflow, run or annotation', async () => {
  const sha = SHA(1), body = { failed: sha, culprit: SHA(2), pull: 42, check: 'x' };
  const runs = [{ id: 7, display_title: `culprit of ${sha}`, conclusion: 'success', created_at: '2026-12-23T10:00:00Z', html_url: 'https://example.invalid/r/7' }];
  const replies = (over = {}) => ({ runs, notes: [{ title: 'broken-by', message: JSON.stringify(body) }], missing: false, ...over });
  const hub = o => {
    const r = replies(o);
    return github({ repo: 'o/r', base: 'main', run: async (_cmd, args) => {
      const url = args.find(a => String(a).includes('/repos/') || String(a).startsWith('repos/')) ?? args.join(' ');
      if (url.includes('workflows/culprit.yml')) { if (r.missing) throw new Error('gh: Not Found (HTTP 404)'); return JSON.stringify({ workflow_runs: r.runs }); }
      if (url.includes('/jobs')) return JSON.stringify({ jobs: [{ id: 70, name: 'plan' }, { id: 71, name: 'culprit' }] });
      if (url.includes('/annotations')) return JSON.stringify(r.notes);
      if (url.includes('/pulls')) return JSON.stringify([{ number: 42, title: 'Change b', head: { ref: 'of/T-42' } }]);
      throw new Error(`unexpected ${url}`);
    } });
  };
  const got = await hub().culpritAnswer(sha);
  assert.equal(got.culprit, SHA(2));
  assert.deepEqual(got.pr, { number: 42, title: 'Change b', branch: 'of/T-42' });
  assert.equal(got.url, 'https://example.invalid/r/7');
  assert.equal(await hub({ missing: true }).culpritAnswer(sha), null, 'no culprit workflow');
  assert.equal(await hub({ runs: [] }).culpritAnswer(sha), null, 'no run yet');
  assert.equal(await hub({ notes: [] }).culpritAnswer(sha), null, 'no annotation');
  assert.equal(await hub({ notes: [{ title: 'broken-by', message: JSON.stringify({ ...body, failed: SHA(9) }) }] }).culpritAnswer(sha), null, 'an answer for another commit');
  assert.deepEqual(await hub({ runs: [{ ...runs[0], conclusion: 'failure' }] }).culpritAnswer(sha), { none: true, url: 'https://example.invalid/r/7' }, 'a culprit run that failed');
});

test('main marked red, no event comes, the newest result passed: the next look clears the mark and the hold on merges ends', async () => {
  const { db, h, ctx, at } = rig();
  h.main = result('c1', 'failure');
  await lookMain({ ...ctx, first: true });
  assert.match(redWhy(db, 'o/r'), /main is red/);
  assert.equal(repairs(db).length, 1);
  const ticket = repairs(db)[0].id;
  h.main = result('c2', 'success', 101); // the event for c2 never came
  at(11 * 60_000);
  assert.equal(await lookMain(ctx), null);
  assert.equal(redWhy(db, 'o/r'), null, 'the merges that wait go on');
  assert.equal(db.ticket(ticket).intent, 'cancelled', 'the repair ticket closes itself, as the event does');
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, false);
});

// ---- a failure that did not repeat lifts the hold (OSS-4737) ----
const NOREPEAT = (failed, url = 'https://example.invalid/o/r/actions/runs/900') => ({ failed, culprit: 'did not repeat', pull: null, check: 'test', url, pr: null });
// A failed commit c1 (failed twice, so the repair is filed) on a real adapter hub, a newer commit n1 still waiting.
async function redOnAdapter(db, runs, answerOf) {
  const g = mkg(history(['n1', 'c1'], runs)), reruns = [];
  const ctx = { db, hub: { ...adapterHub(g, reruns), culpritAnswer: async sha => answerOf(sha) }, tracker: local({ db }), repoKey: 'r', now: () => 1_000_000, disarm: async () => {} };
  await readMain(ctx, event('c1'));
  runs.c1.push({ ...bad, id: 12 });
  await readMain(ctx, event('c1', 2));
  return { ctx, g };
}
const mergeHeld = async (runs, cleared) => {
  const f = fake([plenty, head, ['commits?sha=main', [{ sha: 'n1' }, { sha: 'c1' }]], ['commits/n1/check-runs', { check_runs: runs.n1 }], ['commits/c1/check-runs', { check_runs: runs.c1 }], ...tail]);
  const g = mkg(f); g.setCleared(cleared);
  return g.armMerge(3);
};

test('a failed commit answered "did not repeat" ends the hold: a merge goes through, the repair ticket closes with the run link, the tests count as flaky', async () => {
  const db = open(':memory:'), runs = { n1: [waiting], c1: [bad] };
  const { ctx } = await redOnAdapter(db, runs, () => null);
  const [t] = repairs(db);
  assert.equal(await mergeHeld(runs, null), MERGE_LATER, 'held while main is red (and fails without the change)');
  ctx.hub.culpritAnswer = async sha => NOREPEAT(sha);
  await readMain(ctx, culpritEvent);
  const s = JSON.parse(db.kv('mainred:o/r'));
  assert.equal(s.red, false);
  assert.equal(s.cleared.sha, 'c1');
  assert.equal(db.ticket(t.id).intent, 'cancelled');
  assert.match(JSON.stringify(db.entries(t.id, 'finding')), /did not repeat[\s\S]*runs\/900/);
  assert.equal(s.flaky.filter(f => f.test === 'tests/a.test.mjs > adds').length, 1, 'recorded as flaky');
  assert.equal(await mergeHeld(runs, s.cleared), 'armed', 'a merge goes through');
  assert.equal((await ctx.hub.mainRun()).conclusion, 'success', 'the newest finished result counts as passed');
  await readMain(ctx, culpritEvent); // the same answer twice acts once
  assert.equal(JSON.parse(db.kv('mainred:o/r')).flaky.length, 1);
  assert.equal(repairs(db).length, 1);
  // A later failed run of the cleared commit removes the mark.
  runs.c1.push({ ...bad, id: 40 });
  await readMain(ctx, event('c1', 3));
  assert.equal(JSON.parse(db.kv('mainred:o/r')).cleared, null);
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, true);
  assert.equal(await mergeHeld(runs, null), MERGE_LATER);
});

test('the same answer for an older failed commit leaves main red', async () => {
  const db = open(':memory:'), runs = { n1: [waiting], c1: [bad] };
  const { ctx } = await redOnAdapter(db, runs, () => null);
  ctx.hub.culpritAnswer = async () => NOREPEAT('older'); // names a commit main is not held on
  await readMain(ctx, culpritEvent);
  const s = JSON.parse(db.kv('mainred:o/r'));
  assert.equal(s.red, true);
  assert.equal(s.cleared ?? null, null);
  assert.notEqual(db.ticket(repairs(db)[0].id).intent, 'cancelled');
  assert.equal(await mergeHeld(runs, null), MERGE_LATER);
});

test('after an engine restart the cleared commit holds nothing and files nothing', async () => {
  const db = open(':memory:'), runs = { n1: [waiting], c1: [bad] };
  const { ctx } = await redOnAdapter(db, runs, sha => NOREPEAT(sha));
  await readMain(ctx, culpritEvent);
  const before = db.tickets().length;
  // A new engine: a new hub with no memory, the same database. Its first look and its merge read the record.
  const g2 = mkg(history(['n1', 'c1'], runs)), ctx2 = { ...ctx, hub: { ...adapterHub(g2), culpritAnswer: async () => null }, first: true };
  assert.equal(await lookMain(ctx2), null, 'the look finds main passed');
  assert.equal(db.tickets().length, before, 'files nothing');
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, false);
  assert.equal((await ctx2.hub.mainRun()).conclusion, 'success');
});

test('a "repaired" answer is written as a repaired failure, never as a culprit', () => {
  const t = answerText({ failed: SHA(1), culprit: 'repaired', url: 'https://example.test/run/9' });
  assert.match(t.text, /^The failure is repaired:/);
  assert.equal(withLead('Broken by: commit x.\n\nrest', t.text), `${t.text}\n\nrest`);
});

test('a red main or an unfinished tip is looked at again after a minute though the tip stays, a finished green one after an hour', async () => {
  let t = 1_000_000, reads = 0, result = { sha: 'c1', tip: 'c1', conclusion: 'success' };
  const db = open(':memory:');
  const hub = { slug: 'o/same-tip', requiredCheck: 'gate', mainRun: async () => { reads++; return result; }, runFailures: async () => ({ tests: [], log: '' }) };
  const ctx = { db, hub, now: () => t };
  db.kv('mainred:tip:o/same-tip', 'c1');
  const looks = async () => { reads = 0; t += 2 * 60 * 60_000; await lookMain(ctx); t += 59_000; await lookMain(ctx); assert.equal(reads, 1, 'no second look within the minute'); t += 1000; await lookMain(ctx); return reads; };
  assert.equal(await looks(), 1);
  // An older commit's result is not the tip's own, and neither is no result.
  for (result of [{ sha: 'c0', tip: 'c1', conclusion: 'success' }, { sha: 'c2', tip: 'c2', conclusion: 'success' }, null]) assert.equal(await looks(), 2, JSON.stringify(result));
  result = { sha: 'c1', tip: 'c1', conclusion: 'failure' };
  assert.equal(await looks(), 2);
});

test('a green main that turns red on the same tip after a look is seen by the next one', async () => {
  let t = 1_000_000, result = { sha: 'c0', tip: 'c1', conclusion: 'success' };
  const db = open(':memory:'), off = [];
  const hub = { slug: 'o/late', requiredCheck: 'gate', mainRun: async () => result, runFailures: async () => ({ tests: [], log: '' }) };
  const ctx = { db, hub, now: () => t, disarm: async slug => off.push(slug) };
  db.kv('mainred:tip:o/late', 'c1');
  await lookMain(ctx);
  result = { sha: 'c1', tip: 'c1', conclusion: 'failure' };
  t += 60_000; await lookMain(ctx);
  assert.deepEqual(off, ['o/late']);
});
