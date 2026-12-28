// A red main repairs itself (src/main-red.mjs): rerun once, then one Urgent repair ticket; flaky tests counted; a red main holds no merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { readMain, replayCulprits, ruledOn, answerText, withLead, wantsCulprit, isRepair, REPAIR_ROLE, FLAKY, watchRequired, offRepos, offLine } from '../src/main-red.mjs';
import { builtins } from '../src/steps.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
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
  const db = open(':memory:'), tracker = local({ db }), h = hub();
  let t = 1_000_000;
  const ctx = { db, hub: h, tracker, repoKey: 'r', now: () => t };
  return { db, h, ctx, at: ms => { t += ms; } };
};
const repairs = db => db.tickets().filter(isRepair);

test('main that fails twice gives one Urgent repair ticket with the failed tests and the merges since the last pass', async () => {
  const { db, h, ctx } = rig();
  h.main = result('c1', 'failure');
  await readMain(ctx, event('c1'));
  assert.deepEqual(h.reruns, [100], 'the failed jobs run again once');
  assert.equal(repairs(db).length, 0, 'no ticket after the first failure');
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

test('a test file that passed on the second try of its job counts as flaky once for each commit; the third commit files the repair', async () => {
  const { db, h, ctx } = rig(), asked = [];
  h.unstableTests = async sha => { asked.push(sha); return [{ test: 'tests/slow.test.mjs', url: `https://example.invalid/${sha}` }]; };
  for (const sha of ['c1', 'c1', 'c2']) { h.main = result(sha, 'success'); await readMain(ctx, event(sha)); }
  assert.deepEqual(asked, ['c1', 'c2'], 'a commit read again is not counted again');
  assert.equal(repairs(db).length, 0);
  h.unstableTests = async () => { throw new Error('unreadable'); };
  h.main = result('c3', 'success'); await readMain(ctx, event('c3'));
  assert.equal(repairs(db).length, 0, 'an answer that cannot be read counts nothing and stops nothing');
  h.unstableTests = async sha => [{ test: 'tests/slow.test.mjs', url: `https://example.invalid/${sha}` }];
  h.main = result('c4', 'success'); await readMain(ctx, event('c4'));
  const [t] = repairs(db);
  assert.match(t.body, /tests\/slow\.test\.mjs/);
  assert.match(t.body, /3 times in 7 days/);
});

test('the unstable tests of a commit come from the warnings of its checks, and a check with none is not read', async () => {
  const row = (id, n) => ({ id, name: `test ${id}`, html_url: `https://example.invalid/job/${id}`, output: { annotations_count: n } });
  const f = fake([plenty, ['commits/c1/check-runs', { check_runs: [row(1, 0), row(2, 2)] }],
    ['check-runs/2/annotations', [{ title: 'unstable test', path: 'tests/slow.test.mjs', message: 'm' }, { title: 'other', path: 'x', message: 'm' }]]]);
  assert.deepEqual(await mkg(f).unstableTests('c1'), [{ test: 'tests/slow.test.mjs', url: 'https://example.invalid/job/2' }]);
  assert.ok(!f.calls.some(c => c.includes('check-runs/1/annotations')));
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

// The adapter: how main is read.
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

// The commits of a branch, newest first, and the check runs of each (one reply per commit).
const history = (shas, runsBy) => fake([plenty, ['commits?sha=main', shas.map(sha => ({ sha }))], ...shas.map(sha => [`commits/${sha}/check-runs`, { check_runs: runsBy[sha] ?? [] }])]);
const mkg = f => github({ repo: 'o/r', run: f.run, requiredCheck: 'gate', base: 'main' });
const bad = { id: 3, name: 'gate', status: 'completed', conclusion: 'failure', details_url: 'https://example.invalid/o/r/actions/runs/55/job/9', html_url: 'https://example.invalid/o/r/actions/runs/55' };
const good = { ...bad, id: 9, conclusion: 'success' };
const tested = { id: 99, name: 'test (ubuntu-latest)', status: 'completed', conclusion: 'success' }; // a gate passes only with its tests run
const waiting = { ...bad, id: 8, status: 'in_progress', conclusion: null };

test('mainRun reads the newest finished result: newer commits that wait, run or were cancelled are passed over', async () => {
  assert.deepEqual(await mkg(history(['tip'], { tip: [bad] })).mainRun(), { sha: 'tip', base: 'main', tip: 'tip', conclusion: 'failure', name: 'gate', run: '55', id: 3, url: bad.html_url });
  assert.equal(await mkg(history(['tip'], { tip: [{ ...bad, id: 4, conclusion: 'cancelled' }] })).mainRun(), null, 'only a cancelled run: no result');
  assert.equal((await mkg(history(['tip'], { tip: [bad, { ...bad, id: 4, conclusion: 'cancelled' }] })).mainRun()).conclusion, 'failure', 'the cancelled run is skipped, the finished one before it counts');
  const r = await mkg(history(['n3', 'n2', 'old'], { n3: [waiting], n2: [{ ...bad, id: 4, conclusion: 'cancelled' }], old: [bad] })).mainRun();
  assert.deepEqual([r.sha, r.tip, r.conclusion], ['old', 'n3', 'failure'], 'a failure that finished after newer commits arrived is the result');
  const p = await mkg(history(['n2', 'n1', 'old'], { n2: [waiting], n1: [good, tested], old: [bad] })).mainRun();
  assert.deepEqual([p.sha, p.conclusion], ['n1', 'success'], 'a newer commit that passed decides over an older failure');
  assert.equal(await mkg(history(['n1', 'n2'], { n1: [waiting] })).mainRun(), null, 'no finished result in the list: unknown');
});

test('a gate that passed with its tests skipped is no pass: the commit is passed over and the older failure still decides', async () => {
  const skipTests = { id: 98, name: 'test (ubuntu-latest)', status: 'completed', conclusion: 'skipped' };
  const r = await mkg(history(['n1', 'old'], { n1: [good, skipTests], old: [bad] })).mainRun();
  assert.deepEqual([r.sha, r.conclusion], ['old', 'failure'], 'an untested commit does not end a red main');
  assert.equal(await mkg(history(['n1'], { n1: [good, { id: 97, name: 'scope', status: 'completed', conclusion: 'success' }] })).mainRun(), null, 'a gate of this shape with no test row at all ran no tests');
  const p = await mkg(history(['n1', 'old'], { n1: [good, tested], old: [bad] })).mainRun();
  assert.deepEqual([p.sha, p.conclusion], ['n1', 'success'], 'a gate whose tests ran passes');
});

// The required checks come from GitHub when no setting names one (OSS-4365).
const ruleOf = (...ctx) => ['rules/branches/main', [{ type: 'required_status_checks', parameters: { required_status_checks: ctx.map(context => ({ context })) } }]];
const runOf = (id, conclusion, name) => [`check_name=${name}`, { check_runs: [{ id, status: 'completed', conclusion, details_url: `https://example.invalid/o/r/actions/runs/${id}/job/9`, html_url: `https://example.invalid/o/r/actions/runs/${id}` }] }];
// With two required checks the commit's whole list is read, once.
const bothRuns = (...runs) => ['check-runs?per_page=100', { check_runs: runs.map(([id, conclusion, name]) => ({ name, ...runOf(id, conclusion, name)[1].check_runs[0] })) }];
const noSetting = replies => { const f = fake([plenty, ...replies]); return { ...f, g: github({ repo: 'o/r', run: f.run, base: 'main' }) }; };

test('a repository with a rule on GitHub and no setting gets the repair, and a red main holds no merge', async () => {
  const f = noSetting([ruleOf('gate'), ['commits?sha=main', [{ sha: 'tip' }]], runOf(2, 'failure', 'gate'), head, ...tail]);
  assert.deepEqual(await f.g.requiredChecks(), ['gate']);
  assert.equal((await f.g.mainRun()).conclusion, 'failure', 'the repair reads main');
  const rules = () => f.calls.filter(c => c.includes('rules/branches/main')).length;
  assert.equal(rules(), 1, 'the answer is kept for a day');
  const p = await f.g.pr(3);
  assert.deepEqual([p.state, p.checks.failing, p.checks.pending], ['open', [], []], 'main is red and the pull request is ready to merge');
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
  assert.equal((await red.g.mainRun()).conclusion, 'failure');
  const { checks } = await red.g.pr(3);
  assert.deepEqual([checks.failing, checks.pending], [[], []], 'a red main holds no merge');
});

test('a commit with many required checks is read once, not once for each check', async () => {
  const names = ['ci', 'scan', 'lint', 'types'];
  const f = noSetting([ruleOf(...names), ['commits?sha=main', [{ sha: 'tip' }]], bothRuns(...names.map((n, i) => [i + 2, 'success', n]), [9, 'failure', 'extra'])]);
  assert.equal((await f.g.mainRun()).conclusion, 'success', 'a check that is not required does not count');
  assert.equal(f.calls.filter(c => c.includes('/check-runs?')).length, 1);
});

test('the state of a pull request counts all the required checks and no other', async () => {
  const roll = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'scan', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'extra', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const pr = ['pr view', { title: 't', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, statusCheckRollup: roll }];
  const f = noSetting([ruleOf('ci', 'scan'), pr, ...tail]);
  assert.deepEqual((await f.g.pr(3)).checks.failing, ['scan'], 'a failed required check holds the merge');
  const g = noSetting([ruleOf('ci'), pr, ...tail]);
  assert.equal((await g.g.checks(3)).state, 'pass', 'a check GitHub does not require is not read');
});

test('a pull request counts the checks GitHub requires beside the one the setting names; main reads the setting alone', async () => {
  const roll = [{ __typename: 'CheckRun', name: 'gate', status: 'IN_PROGRESS', conclusion: '' }, { __typename: 'CheckRun', name: 'scan', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'extra', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const f = fake([ruleOf('gate', 'scan'), ['pr view', { title: 't', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, statusCheckRollup: roll }], ...tail]);
  const g = github({ repo: 'o/r', run: f.run, requiredCheck: 'gate', base: 'main' });
  const { checks } = await g.pr(3);
  assert.deepEqual([checks.failing, checks.pending], [['scan'], ['gate']]);
  assert.deepEqual(await g.requiredChecks(), ['gate']);
});

test('the repair ticket holds the answers the owner already gave about a repository the log names, and no other', async () => {
  const { db, h, ctx } = rig();
  const answer = (ticket, text, choice) => { db.upsertTicket({ id: ticket, source: 'local', job: 'build', title: ticket, body: '' }); db.addEntry({ ticket, kind: 'question', round: 1, key: `q:${ticket}:1`, body: { text } }); db.addEntry({ ticket, kind: 'answer', round: 1, key: `a:${ticket}:1`, body: { choice, text: choice } }); };
  answer('S-1', 'May I make the scanner repository again?', 'Yes, make it and pin that');
  answer('S-2', 'Which colour?', 'Blue');
  answer('T-41', 'Keep the old name?', 'No');
  ctx.now = () => Date.now();
  h.runFailures = async () => ({ tests: [], log: 'Unable to resolve action `O/scanner@abc`' });
  h.main = result('c1', 'failure');
  await readMain(ctx, event('c1'));
  h.main = result('c1', 'failure', 200);
  await readMain(ctx, event('c1', 2));
  const [t] = repairs(db);
  assert.match(t.body, /S-1 round 1: "May I make the scanner repository again\?" He answered: "Yes, make it and pin that"/);
  assert.match(t.body, /T-41 round 1/, 'an answer on the ticket of a merge counts');
  assert.match(t.body, /Never ask what one of them settles/);
  assert.match(t.body, /was for that ticket alone/, 'an earlier yes is no standing permission');
  assert.doesNotMatch(t.body, /Which colour/);
  assert.deepEqual(ruledOn(db, { slug: 'o/r', log: 'o/scanner', now: Date.now() + 4 * DAY }), [], 'an old answer is left out');
});

test('the status names each repository where the repair is off', async () => {
  const db = open(':memory:');
  const hubs = [{ slug: 'o/on', requiredRead: async () => ['gate'] }, { slug: 'o/off', requiredRead: async () => [] }, { slug: 'o/down', requiredRead: async () => { throw new Error('refused'); } }, { slug: 'o/zero', requiredCheck: undefined }];
  assert.deepEqual(await watchRequired(db, hubs), ['o/off', 'o/zero']);
  assert.deepEqual(offRepos(db), ['o/off', 'o/zero'], 'kept for the status command');
  assert.match(offLine(offRepos(db)), /off .*: o\/off, o\/zero/);
  assert.equal(offLine([]), null, 'nothing is named when every repository has a check');
});

// OSS-4422: a main that was red before the engine looked.
import { lookMain } from '../src/main-red.mjs';

test('main red before the engine started: the first look files one repair ticket, and no second look files another', async () => {
  const { db, h, ctx } = rig();
  h.main = result('c1', 'failure');
  const id = await lookMain({ ...ctx, first: true });
  assert.equal(repairs(db).length, 1);
  assert.equal(repairs(db)[0].id, id);
  assert.match(repairs(db)[0].body, /already failing on main/);
  assert.match(repairs(db)[0].body, /tests\/a\.test\.mjs > adds/);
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

// A ticket whose pull request 7 is open and fails; its agent changes nothing until main passes. fails: the failed tests of the pull request.
const LANDING = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'landed', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
async function stuck({ fails = [], checks = { failing: ['gate'], pending: [] }, roles = [] }) {
  const w = { calls: [], t: 1_800_000_000_000 }, db = w.db = open(':memory:', { now: () => w.t }), tracker = local({ db });
  const p = w.pr = { state: 'open', conflicting: false, branch: branchFor('A-1'), head: 'h1', checks };
  const h = w.h = hub({ findPr: async () => (p.state === 'open' ? { number: 7 } : null), pr: async () => ({ ...p }), prState: async () => p.state, changed: async () => p.state !== 'merged', localHead: async () => null,
    branchFacts: async () => ({ tip: null, prs: [] }), checks: async () => ({}), failedTests: async () => fails.map(name => ({ name })), failedLog: async () => 'boom', deleteBranch: async () => {} });
  const agent = { limitMs: () => 7_200_000, run: async call => {
    w.calls.push(call.instructions.join('\n'));
    if (w.green) p.state = 'merged';
    return { status: 'done', result: 'x', met: [{ line: 1, evidence: 'read back' }], leftOut: [], proof: { sessionId: 's' } };
  } };
  const adapters = { tracker, agent, github: h, githubs: [h], githubFor: () => h };
  db.upsertTicket({ id: 'A-1', source: 'local', job: 'build', intent: 'open', repo: 'r', title: 'Add a sum', body: 'Done when:\n- it adds', roles });
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: LANDING }, ...builtins(adapters), adapters, rules: { repoInfo: { r: { github: 'o/r' } } } });
  w.go = async (n = 6) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  w.main = async (sha, conclusion, run) => { h.main = result(sha, conclusion, run); db.addEvent({ key: `main:${sha}:${conclusion}`, source: 'github', type: 'check.finished', payload: { repo: 'o/r', sha, attempt: 1, branch: 'main', prs: [] } }); await w.go(); };
  w.step = () => db.waitingStep(db.runsOf('A-1')[0].id)?.output;
  db.upsertTicket({ id: 'R-1', source: 'local', job: 'build', intent: 'held', repo: 'r', roles: [REPAIR_ROLE] }); // the repair is somebody's already
  db.kv('mainred:o/r', JSON.stringify({ red: true, ticket: 'R-1', sha: 'c1', flaky: [], tests: ['tests/a.test.mjs > adds'] }));
  h.main = result('c1', 'failure');
  await w.go();
  return w;
}

for (const [name, given] of [['on the same test as main', { fails: ['tests/a.test.mjs > adds'] }], ['on a check that is red on main', { checks: { failing: [], pending: [], onMain: ['gate'] } }]])
  test(`a pull request that failed ${name} waits with no agent after one round, and its agent starts again once main passes`, async () => {
    const w = await stuck(given);
    assert.equal(w.calls.length, 2, 'the build and one round');
    assert.equal(w.step().said.on, 'main');
    w.t += 60 * 60_000; await w.go();
    assert.equal(w.calls.length, 2, 'nothing starts while main is red');
    w.green = true;
    w.pr.checks = { failing: ['gate'], pending: [] };
    await w.main('c2', 'success', 300);
    assert.equal(w.calls.length, 3, 'at the event, with no time gone by');
    assert.match(w.calls[2], /merge origin\/main first/);
    assert.equal(w.db.runsOf('A-1')[0].state, 'done');
  });

test('a pull request that also failed on another test, and the repair of main, never wait for main', async () => {
  for (const given of [{ fails: ['tests/a.test.mjs > adds', 'tests/z.test.mjs > other'] }, { fails: ['tests/a.test.mjs > adds'], roles: [REPAIR_ROLE] }]) {
    const w = await stuck(given);
    assert.ok(w.calls.length > 2, String(w.calls.length));
    assert.notEqual(w.step()?.said?.on, 'main');
  }
});

test('a failure of main that did not repeat starts the waiting agent again too', async () => {
  const w = await stuck({ fails: ['tests/a.test.mjs > adds'] });
  w.h.culpritAnswer = async sha => NOREPEAT(sha);
  w.green = true;
  w.db.addEvent({ key: 'culprit', source: 'github', ...culpritEvent });
  await w.go();
  assert.equal(w.db.runsOf('A-1')[0].state, 'done');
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

test('a gate run that fails after a newer commit arrived files the repair', async () => {
  const { db, ctx } = rig(), reruns = [];
  const runs = { n1: [waiting], a: [bad] };
  const f = history(['n1', 'a'], runs);
  const g = mkg(f);
  ctx.hub = adapterHub(g, reruns);
  await readMain(ctx, event('a'));
  assert.deepEqual(reruns, ['55'], 'a failed run is acted on although a newer commit is waiting');
  await readMain(ctx, event('a', 2));
  assert.equal(repairs(db).length, 0, 'the same result read again: no second rerun');
  runs.a.push({ ...bad, id: 12 }); // the rerun failed too
  await readMain(ctx, event('a', 2));
  assert.equal(repairs(db).length, 1, 'filed');
  // A commit newer than the failed one that waits, runs or was cancelled does not make main pass.
  const reads = async newer => (await mkg(history(['n1', 'a'], { n1: newer, a: [bad] })).mainRun()).conclusion;
  assert.equal(await reads([waiting]), 'failure', 'waiting');
  assert.equal(await reads([{ ...waiting, status: 'queued' }]), 'failure', 'queued');
  assert.equal(await reads([{ ...bad, id: 20, conclusion: 'cancelled' }]), 'failure', 'cancelled');
  assert.equal(await reads([good, tested]), 'success', 'a newer commit passed');
});

test('a passing rerun of the failed commit ends the red and closes the repair ticket; a passing rerun of an older commit leaves main red', async () => {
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
  const { db, h, ctx } = rig();
  h.main = withId(result('n1', 'success', 9), 9);
  await readMain(ctx, event('a')); // a late event of the older failed commit
  assert.equal(db.kv('mainred:o/r'), null);
  assert.deepEqual([h.reruns, repairs(db).length], [[], 0]);
  const g = mkg(history(['n1', 'a'], { n1: [good, tested], a: [bad] })), reruns = [];
  const real = adapterHub(g, reruns);
  assert.equal(await lookMain({ ...ctx, hub: real, first: true }), null);
  assert.deepEqual([reruns, repairs(db).length], [[], 0]);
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

test('main marked red, no event comes, the newest result passed: the next look clears the mark', async () => {
  const { db, h, ctx, at } = rig();
  h.main = result('c1', 'failure');
  await lookMain({ ...ctx, first: true });
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, true);
  assert.equal(repairs(db).length, 1);
  const ticket = repairs(db)[0].id;
  h.main = result('c2', 'success', 101); // the event for c2 never came
  at(11 * 60_000);
  assert.equal(await lookMain(ctx), null);
  assert.equal(db.ticket(ticket).intent, 'cancelled', 'the repair ticket closes itself, as the event does');
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, false);
});

// ---- a failure that did not repeat ends the red (OSS-4737) ----
const NOREPEAT = (failed, url = 'https://example.invalid/o/r/actions/runs/900') => ({ failed, culprit: 'did not repeat', pull: null, check: 'test', url, pr: null });
// A failed commit c1 (failed twice, so the repair is filed) on a real adapter hub, a newer commit n1 still waiting.
async function redOnAdapter(db, runs, answerOf) {
  const g = mkg(history(['n1', 'c1'], runs)), reruns = [];
  const ctx = { db, hub: { ...adapterHub(g, reruns), culpritAnswer: async sha => answerOf(sha) }, tracker: local({ db }), repoKey: 'r', now: () => 1_000_000 };
  await readMain(ctx, event('c1'));
  runs.c1.push({ ...bad, id: 12 });
  await readMain(ctx, event('c1', 2));
  return { ctx, g };
}
const mainReads = async (runs, cleared) => { const g = mkg(history(['n1', 'c1'], runs)); g.setCleared(cleared); return (await g.mainRun()).conclusion; };

test('a failed commit answered "did not repeat" ends the red: main reads as passed, the repair ticket closes with the run link, the tests count as flaky', async () => {
  const db = open(':memory:'), runs = { n1: [waiting], c1: [bad] };
  const { ctx } = await redOnAdapter(db, runs, () => null);
  const [t] = repairs(db);
  assert.equal(await mainReads(runs, null), 'failure');
  ctx.hub.culpritAnswer = async sha => NOREPEAT(sha);
  await readMain(ctx, culpritEvent);
  const s = JSON.parse(db.kv('mainred:o/r'));
  assert.equal(s.red, false);
  assert.equal(s.cleared.sha, 'c1');
  assert.equal(db.ticket(t.id).intent, 'cancelled');
  assert.match(JSON.stringify(db.entries(t.id, 'finding')), /did not repeat[\s\S]*runs\/900/);
  assert.equal(s.flaky.filter(f => f.test === 'tests/a.test.mjs > adds').length, 1, 'recorded as flaky');
  assert.equal(await mainReads(runs, s.cleared), 'success');
  assert.equal((await ctx.hub.mainRun()).conclusion, 'success', 'the newest finished result counts as passed');
  await readMain(ctx, culpritEvent); // the same answer twice acts once
  assert.equal(JSON.parse(db.kv('mainred:o/r')).flaky.length, 1);
  assert.equal(repairs(db).length, 1);
  // A later failed run of the cleared commit removes the mark.
  runs.c1.push({ ...bad, id: 40 });
  await readMain(ctx, event('c1', 3));
  assert.equal(JSON.parse(db.kv('mainred:o/r')).cleared, null);
  assert.equal(JSON.parse(db.kv('mainred:o/r')).red, true);
  assert.equal(await mainReads(runs, null), 'failure');
});

test('a late "did not repeat" answer closes the repair ticket after a newer commit passed, even with a build started', async () => {
  const { db, h, ctx } = rig();
  h.culpritAnswer = async () => null;
  h.main = result('c1', 'failure'); await readMain(ctx, event('c1')); await readMain(ctx, event('c1', 2));
  const [t] = repairs(db);
  db.startRun({ id: `${t.id}#1`, ticket: t.id, job: 'build' }); // a build started, no pull request
  h.main = result('c2', 'success', 300); await readMain(ctx, event('c2')); // the red mark ends; the started build keeps the ticket
  const s = JSON.parse(db.kv('mainred:o/r'));
  assert.equal(s.red, false);
  assert.equal(s.repairSha, 'c1');
  assert.notEqual(db.ticket(t.id).intent, 'cancelled');
  assert.ok(wantsCulprit(db, 'o/r'), 'the poll still lists the culprit runs');
  h.culpritAnswer = async sha => ({ failed: sha, culprit: 'did not repeat', pull: null, check: 'test', url: 'https://example.invalid/o/r/actions/runs/900', pr: null });
  await readMain(ctx, culpritEvent);
  assert.equal(db.ticket(t.id).intent, 'cancelled', 'closed on the late answer');
  assert.match(JSON.stringify(db.entries(t.id, 'finding')), /did not repeat[\s\S]*runs\/900/);
  assert.equal(JSON.parse(db.kv('mainred:o/r')).repairSha, null);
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
  assert.equal(await mainReads(runs, null), 'failure');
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
  // A look that finds a newer tip with its own result has seen that tip.
  result = { sha: 'c2', tip: 'c2', conclusion: 'success' };
  assert.equal(await looks(), 1);
  // An older commit's result is not the tip's own, and neither is no result.
  for (result of [{ sha: 'c0', tip: 'c1', conclusion: 'success' }, { sha: 'c1', tip: 'c2', conclusion: 'success' }, null]) assert.equal(await looks(), 2, JSON.stringify(result));
  result = { sha: 'c1', tip: 'c1', conclusion: 'failure' };
  assert.equal(await looks(), 2);
});

test('a green main that turns red on the same tip after a look is seen by the next one', async () => {
  let t = 1_000_000, result = { sha: 'c0', tip: 'c1', conclusion: 'success' };
  const db = open(':memory:');
  const hub = { slug: 'o/late', requiredCheck: 'gate', mainRun: async () => result, runFailures: async () => ({ tests: [], log: '' }) };
  const ctx = { db, hub, now: () => t };
  db.kv('mainred:tip:o/late', 'c1');
  await lookMain(ctx);
  result = { sha: 'c1', tip: 'c1', conclusion: 'failure' };
  t += 60_000; await lookMain(ctx);
  assert.equal(JSON.parse(db.kv('mainred:o/late')).red, true);
});

// Replays the live culprit run (runs 52073808583, 52079877127, 52081782504): its name is the run-name `culprit of <failed sha>`, its path the
// workflow file, its head the failed commit. The answer read gave "did not repeat" and none of the three reached a ticket.
const LIVE = sha => ({ type: 'check.finished', payload: { repo: 'o/r', name: `culprit of ${sha}`, path: '.github/workflows/culprit.yml', run: 900, attempt: 1, conclusion: 'success', sha, branch: 'main', prs: [], url: 'https://example.invalid/o/r/actions/runs/900' } });

test('a live culprit run (named culprit of <sha>) writes the answer on the open repair ticket', async () => {
  const { db, h, ctx } = rig();
  let given = null;
  h.culpritAnswer = async sha => (given && given.failed === sha ? given : null);
  await fail2(ctx, h);
  given = answer();
  await readMain(ctx, LIVE('c1'));
  assert.ok(repairs(db)[0].body.startsWith('Broken by: pull request 42'));
});

test('a live culprit run closes an open repair on did not repeat, and a fault of the answer read is logged', async () => {
  const { db, h, ctx } = rig();
  const logs = [];
  ctx.log = m => logs.push(m);
  h.culpritAnswer = async () => { throw new Error('answer read refused'); };
  await fail2(ctx, h);
  await readMain(ctx, LIVE('c1'));
  assert.ok(logs.some(m => /answer read refused/.test(m)), 'the fault is logged, not swallowed');
  h.culpritAnswer = async sha => answer({ failed: sha, culprit: 'did not repeat', pull: null, pr: null });
  await readMain(ctx, LIVE('c1'));
  assert.equal(db.ticket(repairs(db)[0].id).intent, 'cancelled');
});

// ---- a culprit answer that comes after its repair ticket (OSS-8993) ----
// The stored live shapes (runs 52179380370 and 52137793140): the run-name carries the failed commit, the run's own sha is the main tip,
// and the answer is the job annotation { failed, culprit, pull, check }.
const A1 = SHA('a'), A2 = SHA('b'), TIP = SHA('f');
const LATE = (failed, run) => ({ type: 'check.finished', payload: { repo: 'o/r', name: `culprit of ${failed}`, path: '.github/workflows/culprit.yml', run, attempt: 1, conclusion: 'success', sha: TIP, branch: 'main', prs: [], url: `https://example.invalid/o/r/actions/runs/${run}` } });
const annotation = (failed, culprit = 'did not repeat') => ({ failed, culprit, pull: null, check: 'gate', url: 'https://example.invalid/o/r/actions/runs/900', pr: null });
// Main failed on A1; the repair ticket exists; main failed again on A2 (added to the ticket); no answer is there yet.
async function twoHeld() {
  const r = rig(), answers = {};
  r.h.culpritAnswer = async sha => answers[sha] ?? null;
  await fail2(r.ctx, r.h, A1, 100);
  await fail2(r.ctx, r.h, A2, 200);
  return { ...r, answers, ticket: repairs(r.db)[0] };
}
const commentsOf = (db, id) => db.raw.prepare('SELECT * FROM entries WHERE ticket=?').all(id).map(e => String(e.body)).join('\n');

test('a late answer for the first failed commit and one for a commit added later are each written on the open repair ticket', async () => {
  const { db, ctx, answers, ticket } = await twoHeld();
  answers[A1] = annotation(A1, SHA('c')); answers[A2] = annotation(A2, SHA('d'));
  await readMain(ctx, LATE(A1, 52137793140));
  await readMain(ctx, LATE(A2, 52179380370));
  const seen = commentsOf(db, ticket.id) + db.ticket(ticket.id).body;
  assert.ok(seen.includes(`commit ${SHA('c')}`), 'the answer for the first commit is there');
  assert.ok(seen.includes(`commit ${SHA('d')}`), 'the answer for the later commit is there');
  assert.equal(db.ticket(ticket.id).intent === 'cancelled', false);
});

test('did not repeat closes the repair only when every failed commit it holds has that answer', async () => {
  const { db, ctx, answers, ticket } = await twoHeld();
  answers[A2] = annotation(A2);
  await readMain(ctx, LATE(A2, 52179380370));
  assert.notEqual(db.ticket(ticket.id).intent, 'cancelled', 'the first commit has no answer yet: the ticket stays open');
  answers[A1] = annotation(A1);
  await readMain(ctx, LATE(A1, 52137793140));
  assert.equal(db.ticket(ticket.id).intent, 'cancelled', 'both did not repeat: it closes');
  assert.match(db.kvJson(`stop:why:${ticket.id}`)?.text ?? '', /did not repeat/);
});

test('an answer that matches no repair ticket is logged with its failed commit and run', async () => {
  const { ctx, h } = rig();
  const logs = []; ctx.log = m => logs.push(m);
  h.culpritAnswer = async sha => annotation(sha);
  await readMain(ctx, LATE(A1, 52188964622));
  assert.ok(logs.some(m => m.includes(A1) && m.includes('52188964622') && /matches no open repair ticket/.test(m)), logs.join('|'));
});

// ---- culprit answers stored before the late-answer fix (OSS-9133) ----
// A stored run the engine already marked handled, as the live engine holds them: nothing reads it again unless the start replays it.
const store = (db, ev, key) => db.addEvent({ key, source: 'github', ...ev }, { handled: true });

test('at start, stored handled did-not-repeat answers for every held commit close the open repair; a test on the code before fails', async () => {
  const { db, ctx, answers, ticket } = await twoHeld();
  answers[A1] = annotation(A1); answers[A2] = annotation(A2);
  store(db, LATE(A1, 52179380370), 'run:a1'); store(db, LATE(A2, 52188964622), 'run:a2');
  assert.notEqual(db.ticket(ticket.id).intent, 'cancelled');
  await replayCulprits(ctx);
  assert.equal(db.ticket(ticket.id).intent, 'cancelled', 'both held commits did not repeat: it closes');
  assert.match(db.kvJson(`stop:why:${ticket.id}`)?.text ?? '', /did not repeat/);
});

test('a stored handled broken-by answer is written once on the open repair; a second start writes nothing new', async () => {
  const { db, h, ctx } = rig();
  let reads = 0;
  h.culpritAnswer = async sha => { reads++; return annotation(sha, SHA('c')); };
  await fail2(ctx, h, A1, 100);
  await fail2(ctx, h, A2, 200);
  const id = repairs(db)[0].id;
  h.culpritAnswer = async sha => null;
  store(db, LATE(A1, 52137793140), 'run:b1');
  h.culpritAnswer = async sha => annotation(sha, SHA('c'));
  await replayCulprits(ctx);
  const once = commentsOf(db, id), count = once.split(`commit ${SHA('c')}`).length;
  assert.ok(count > 1, 'the answer is on the ticket');
  await replayCulprits(ctx);
  assert.equal(commentsOf(db, id).split(`commit ${SHA('c')}`).length, count, 'a second start writes nothing new');
  assert.notEqual(db.ticket(id).intent, 'cancelled');
});

test('a stored did-not-repeat answer for one of two held commits is written and the ticket stays open', async () => {
  const { db, ctx, answers, ticket } = await twoHeld();
  answers[A2] = annotation(A2);
  store(db, LATE(A2, 52188964622), 'run:c2');
  await replayCulprits(ctx);
  assert.match(commentsOf(db, ticket.id) + db.ticket(ticket.id).body, /The failure did not repeat/);
  assert.notEqual(db.ticket(ticket.id).intent, 'cancelled', 'the first commit has no answer: it stays open');
});

// OSS-9474: a repository whose gate has no `test (ubuntu` row (its tests run in a job of another name) never had a pass counted, so a newer
// passing gate left its red main red and its repair ticket open.
test('a newer passing gate of a repository with no test rows ends its red state and closes the repair ticket', async () => {
  const db = open(':memory:'), tracker = local({ db });
  const g = github({ repo: 'o/web', run: history(['new1', 'old1'], { new1: [{ ...good, id: 20 }, { id: 21, name: 'build', status: 'completed', conclusion: 'success' }], old1: [bad] }).run, requiredCheck: 'gate', base: 'main' });
  const t = await tracker.create({ title: 'Repair the red main of web', body: 'b', roles: [REPAIR_ROLE], job: 'build' });
  // The stored state shape of the live record: red on an old commit, the repair ticket named, a look kept for the newer tip.
  db.kv('mainred:o/web', JSON.stringify({ red: true, ticket: t.id, sha: 'old1', repairSha: 'old1', since: 1, rerun: null, flaky: [], tests: [], held: ['h1', 'h2'] }));
  db.kv('mainred:tip:o/web', 'new1');
  db.kv('mainred:look:o/web', '0 new1');
  const ctx = { db, hub: { ...g, slug: 'o/web', rerunMain: async () => {} }, tracker, repoKey: 'web', now: () => 5_000_000 };
  await lookMain(ctx);
  assert.equal(JSON.parse(db.kv('mainred:o/web')).red, false, 'the newer pass ends the red state');
  assert.equal(db.ticket(t.id).intent, 'cancelled', 'the repair ticket closes');
});

// A web gate: legs scope and tests (1..4) with a skipped macOS leg; the stored record is red on an old commit with held commits.
test('a newer passing gate with tests (N) legs ends the red state and closes the repair ticket', async () => {
  const db = open(':memory:'), tracker = local({ db });
  const row = (id, name, conclusion) => ({ id, name, status: 'completed', conclusion });
  const web = [{ ...good, id: 20 }, row(21, 'scope', 'success'), ...[1, 2, 3, 4].map(n => row(30 + n, `tests (${n})`, 'success')), row(40, 'macos', 'skipped')];
  const g = github({ repo: 'o/web', run: history(['new1', 'old1'], { new1: web, old1: [bad] }).run, requiredCheck: 'gate', base: 'main' });
  const t = await tracker.create({ title: 'Repair the red main of web', body: 'b', roles: [REPAIR_ROLE], job: 'build' });
  db.kv('mainred:o/web', JSON.stringify({ red: true, ticket: t.id, sha: 'old1', repairSha: 'old1', since: 1, rerun: null, flaky: [], tests: [], held: ['h1', 'h2'] }));
  db.kv('mainred:tip:o/web', 'new1');
  db.kv('mainred:look:o/web', '0 new1');
  const ctx = { db, hub: { ...g, slug: 'o/web', rerunMain: async () => {} }, tracker, repoKey: 'web', now: () => 5_000_000 };
  await lookMain(ctx);
  assert.equal(JSON.parse(db.kv('mainred:o/web')).red, false);
  assert.equal(db.ticket(t.id).intent, 'cancelled');
});

// ---- a held commit with no culprit answer does not keep a repair open once main passes on a newer commit ----
const HELD_A = SHA('a'), HELD_B = SHA('b'), FIRST = SHA('c');
// The stored shape of a live repair: red=false, the first failed commit done, two held commits with no done mark.
async function storedRepair() {
  const r = rig();
  await fail2(r.ctx, r.h, FIRST);
  const key = 'mainred:o/r', s = JSON.parse(r.db.kv(key));
  s.red = false; s.sha = null; s.rerun = null;
  s.held = [{ sha: FIRST, done: 'did not repeat' }, { sha: HELD_A }, { sha: HELD_B }];
  r.db.kvJson(key, s);
  return r;
}
const answers = { [HELD_A]: null, [HELD_B]: { none: true, url: 'https://example.invalid/o/r/actions/runs/902' } };

test('main passed on a newer commit: held commits whose culprit run gave no answer or an unreadable one close the repair ticket, naming both', async () => {
  const { db, h, ctx, at } = await storedRepair();
  const [t] = repairs(db);
  h.culpritAnswer = async sha => answers[sha] ?? null;
  h.main = result('n9', 'success', 300);
  at(11 * 60_000);
  await lookMain(ctx);
  assert.equal(db.ticket(t.id).intent, 'cancelled');
  const said = JSON.stringify(db.kvJson(`stop:why:${t.id}`) ?? {});
  assert.ok(said.includes(HELD_A.slice(0, 8)) && said.includes(HELD_B.slice(0, 8)), `the reason names both commits: ${said}`);
  assert.match(said, /Main passes again/);
});

test('a culprit run whose again, decide and range jobs are skipped reads as one typed answer', async () => {
  const sha = SHA(1);
  const runs = [{ id: 7, display_title: `culprit of ${sha}`, conclusion: 'success', created_at: '2026-12-23T10:00:00Z', html_url: 'https://example.invalid/r/7' }];
  const jobs = [['plan', 'success'], ['culprit', 'success'], ['again', 'skipped'], ['decide', 'skipped'], ['range', 'skipped']].map(([name, conclusion], i) => ({ id: 70 + i, name, conclusion }));
  const g = github({ repo: 'o/r', base: 'main', run: async (_cmd, args) => {
    const url = args.find(a => String(a).includes('/repos/') || String(a).startsWith('repos/')) ?? args.join(' ');
    if (url.includes('workflows/culprit.yml')) return JSON.stringify({ workflow_runs: runs });
    if (url.includes('/jobs')) return JSON.stringify({ jobs });
    if (url.includes('/annotations')) return JSON.stringify([]);
    throw new Error(`unexpected ${url}`);
  } });
  assert.deepEqual(await g.culpritAnswer(sha), { none: true, skipped: true, url: 'https://example.invalid/r/7' });
});

test('a held commit with no answer keeps the repair ticket open while main has not passed on a newer commit', async () => {
  const { db, h, ctx, at } = await storedRepair();
  const [t] = repairs(db);
  h.culpritAnswer = async sha => answers[sha] ?? null;
  h.main = result(HELD_A, 'failure', 301); // main is still red
  at(11 * 60_000);
  await lookMain(ctx);
  assert.notEqual(db.ticket(t.id).intent, 'cancelled');
});
