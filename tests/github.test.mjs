import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, RateLimited, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { open } from '../src/db.mjs';

useKernel(createKernel);

// A fake `run`: answers each call from a list of [matcher, reply] pairs and records every call.
function fake(replies) {
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    for (const [match, reply] of replies) {
      if (line.includes(match)) {
        if (reply instanceof Error) throw reply;
        return typeof reply === 'function' ? reply(line) : typeof reply === 'string' ? reply : JSON.stringify(reply);
      }
    }
    return '';
  };
  return { run, calls };
}
const plenty = ['api rate_limit', { resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } }];
const roots = ['rev-list --max-parents=0', 'r0\n']; // every ref has the one root: the push check of old history (src/roots.mjs) passes
const gh = (replies, opts = {}) => {
  const f = fake([plenty, ...replies, roots]);
  return { ...f, g: github({ repo: 'o/r', run: viaPrView(f.run), ...opts }) };
};

test('the GitHub adapter pushes a branch with git', async () => {
  const { g, calls } = gh([['rev-parse --verify refs/heads/of/b-cd4a8a25abc2', 'abc\n']]);
  await g.push({ branch: 'of/b-cd4a8a25abc2' });
  // No remote branch yet: the lease says it must still not exist.
  assert.deepEqual(calls, ['git rev-parse --verify refs/heads/of/b-cd4a8a25abc2', 'git ls-remote origin refs/heads/of/b-cd4a8a25abc2', 'git fetch --quiet origin +HEAD:refs/remotes/origin/HEAD', 'git rev-list --max-parents=0 abc', 'git rev-list --max-parents=0 refs/remotes/origin/HEAD', 'git merge-base --is-ancestor refs/remotes/origin/HEAD abc', 'git push --force-with-lease=refs/heads/of/b-cd4a8a25abc2: origin abc:refs/heads/of/b-cd4a8a25abc2']);
});

test('a branch that does not build on the remote default branch is refused and nothing is pushed', async () => {
  const { g, calls } = gh([['rev-parse --verify refs/heads/of/b-cd4a8a25abc2', 'abc\n'], ['merge-base --is-ancestor', Object.assign(new Error('git exited 1: '), { code: 1 })]], { base: 'main' });
  await assert.rejects(g.push({ branch: 'of/b-cd4a8a25abc2' }), e => e.kind === 'refused' && /does not build on origin\/main/.test(e.message));
  assert.ok(calls.some(c => c.startsWith('git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main')));
  assert.ok(!calls.some(c => c.startsWith('git push')));
});

test('a failed ancestor check other than "not an ancestor" is a failure, not a refusal of the history, and pushes nothing', async () => {
  const { g, calls } = gh([['rev-parse --verify refs/heads/of/b-cd4a8a25abc2', 'abc\n'], ['merge-base --is-ancestor', Object.assign(new Error('git exited 128: bad object'), { code: 128 })]], { base: 'main' });
  await assert.rejects(g.push({ branch: 'of/b-cd4a8a25abc2' }), e => !/does not build on/.test(e.message));
  assert.ok(!calls.some(c => c.startsWith('git push')));
});

test('the GitHub adapter reads checks as pass, fail or pending and names the failing ones', async () => {
  const rollup = s => ({ statusCheckRollup: s });
  const run = (s) => gh([['pr view', rollup(s)]]).g.checks(3);
  assert.deepEqual(await run([{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SKIPPED' }]),
    { state: 'pass', failing: [], pending: [] });
  assert.deepEqual(await run([{ __typename: 'CheckRun', name: 'gate', status: 'IN_PROGRESS', conclusion: '' }, { __typename: 'StatusContext', context: 'ci/x', state: 'SUCCESS' }]),
    { state: 'pending', failing: [], pending: ['gate'] });
  assert.deepEqual(await run([{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'StatusContext', context: 'ci/x', state: 'ERROR' }, { __typename: 'CheckRun', name: 'slow', status: 'QUEUED' }]),
    { state: 'fail', failing: ['gate', 'ci/x'], pending: ['slow'] });
  assert.deepEqual(await run([]), { state: 'none', failing: [], pending: [] });
});

test('the GitHub adapter creates a release once and reuses it after', async () => {
  const made = gh([['release view', new Error('release not found')], ['release create', 'https://github.com/o/r/releases/tag/v1\n']]);
  assert.equal(await made.g.release({ tag: 'v1', target: 'main' }), 'https://github.com/o/r/releases/tag/v1');
  assert.ok(made.calls.some(c => c.startsWith('gh release create v1 --title v1 --generate-notes --target main')));
  const again = gh([['release view', { url: 'https://github.com/o/r/releases/tag/v1' }]]);
  assert.equal(await again.g.release({ tag: 'v1' }), 'https://github.com/o/r/releases/tag/v1');
  assert.ok(!again.calls.some(c => c.includes('release create')));
});

test('a budget the answer\'s headers show as low refuses the next call, with the reset time and no wait', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const f = fake([['api -i repos/o/r', `HTTP/2.0 200 OK\nX-Ratelimit-Remaining: 3\nX-Ratelimit-Reset: ${reset}\n\n{"private":true}`]]);
  const g = github({ repo: 'o/r', run: f.run });
  assert.equal(await g.visibility(), 'private');
  await assert.rejects(g.visibility(), e => e instanceof RateLimited && e.retryAt === reset * 1000);
  assert.equal(f.calls.length, 1);
});

test('the adapter backs off after GitHub says the limit is hit', async () => {
  const f = fake([plenty, ['pr close', new Error('gh exited 1: API rate limit exceeded')]]);
  const g = github({ repo: 'o/r', run: viaPrView(f.run) });
  await assert.rejects(g.closePr(1, 'x'));
  await assert.rejects(g.closePr(1, 'x'), e => e instanceof RateLimited);
});

// The steps and wait checks that runbooks name.
const pr = { pr: 'https://github.com/o/r/pull/9' };
const ctx = (extra = {}) => { const db = open(':memory:'); db.setPr('T-1#1', 9); return { db, run: 'T-1#1', ticket: { id: 'T-1', title: 'Do it' }, outputs: { ...pr }, step: {}, ...extra }; };
// The pull request as the adapter hands it to the steps, in no host's words.
const view = (over = {}) => ({ state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, ...over });
const fakeHub = (over = {}) => ({ checks: async () => ({ state: 'pass', failing: [], pending: [] }), conflicts: async () => false, pr: async () => view(), ...over });

test('the github wait fails on a merge conflict', async () => {
  const conflictedPr = builtins({ github: fakeHub({ pr: async () => view({ conflicting: true }) }) });
  await assert.rejects(conflictedPr.waits['github.pr.merged'](ctx()), /merge conflict/);
});

test('a pull request closed unmerged goes back to its agent, and a merged one ends the wait', async () => {
  const w = builtins({ github: fakeHub({ pr: async () => view({ state: 'closed' }) }) }).waits['github.pr.merged'];
  await assert.rejects(w(ctx()), e => e.landing === 'closed' && /closed without merging/.test(e.sendBack));
  const m = builtins({ github: fakeHub({ slug: 'o/r', pr: async () => view({ state: 'merged' }) }) }).waits['github.pr.merged'];
  assert.equal(await m(ctx()), 'https://github.com/o/r/pull/9');
});

test('the adapter hands the steps a pull request with no host words in it', async () => {
  const raw = { state: 'OPEN', mergeable: 'CONFLICTING', mergeStateStatus: 'BEHIND', headRefName: 'of/b-cd4a8a25abc2', headRefOid: 'abc',
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: 'https://x/runs/1' },
      { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS' }] };
  assert.deepEqual(await gh([['pr view', raw]]).g.pr(3), { state: 'open', conflicting: true, behind: true,
    checks: { failing: ['gate'], pending: ['lint'], cancelled: ['https://x/runs/1'], cut: [{ name: 'gate' }] }, branch: 'of/b-cd4a8a25abc2', head: 'abc' });
});

test('a check of an older run that a newer run of the same workflow replaced is not counted or run again', async () => {
  const check = (conclusion, job, status = 'COMPLETED') => ({ __typename: 'CheckRun', name: 'gate', workflowName: 'gate', status, conclusion, detailsUrl: `https://x/runs/${job}` });
  const pr = rollup => gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]]).g.pr(3);
  // Two runs on one commit: the newer one cancelled the older and still runs.
  assert.deepEqual((await pr([check('CANCELLED', '1/job/7'), check(null, '2/job/8', 'IN_PROGRESS')])).checks, { failing: [], pending: ['gate'], cancelled: [] });
  // The newer one passed, and the older one failed on a description that has changed since: the pull request is green.
  assert.deepEqual((await pr([check('FAILURE', '1/job/7'), check('SUCCESS', '2/job/8'), check('CANCELLED', '1/job/6')])).checks, { failing: [], pending: [], cancelled: [] });
  // A cancelled check of the newest run is named by its run, the same for each attempt, so its one rerun stays one.
  assert.deepEqual((await pr([check('SUCCESS', '1/job/7'), check('CANCELLED', '2/job/9')])).checks, { failing: ['gate'], pending: [], cancelled: ['https://x/runs/2'], cut: [{ name: 'gate' }] });
  // The same check name in another workflow is another check.
  assert.deepEqual((await pr([check('FAILURE', '1/job/7'), { ...check('SUCCESS', '2/job/8'), workflowName: 'mac' }])).checks.failing, ['gate']);
});

test('a rerun of a lower-numbered run that is still live speaks for its workflow, not the cancelled newer run (replay of a stopped run)', async () => {
  const c = (run, name, conclusion, startedAt, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, workflowName: 'gate', status, conclusion, startedAt, detailsUrl: `https://x/runs/${run}/job/${name.length}` });
  // The live shape: run 2 (the higher number) was cancelled by run 1 and its aggregate failed; run 1 was rerun and still runs.
  const rollup = [
    c(1, 'scope', 'SUCCESS', '2026-12-23T09:24:05Z'), c(2, 'scope', 'SUCCESS', '2026-12-23T09:21:50Z'),
    c(2, 'test 1/5', 'CANCELLED', '2026-12-23T09:22:07Z'), c(1, 'test 1/5', '', '2026-12-23T09:24:15Z', 'IN_PROGRESS'),
    c(2, 'gate', 'FAILURE', '2026-12-23T09:23:54Z'),
    { __typename: 'StatusContext', context: 'public-scan', state: 'SUCCESS', startedAt: '2026-12-23T09:23:26Z' },
  ];
  const checks = (await gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]]).g.pr(3)).checks;
  assert.deepEqual(checks, { failing: [], pending: ['test 1/5'], cancelled: [] });
  // The older-numbered run finished green: the pull request is green.
  const done = rollup.map(x => x.workflowName && x.detailsUrl.includes('/runs/1/') ? { ...x, status: 'COMPLETED', conclusion: 'SUCCESS' } : x);
  assert.deepEqual((await gh([['pr view', { state: 'OPEN', statusCheckRollup: done }]]).g.pr(3)).checks, { failing: [], pending: [], cancelled: [] });
});

test('a run that still runs beats a finished run of its workflow that holds cancelled jobs, though its aggregate started last (replay of a stopped run)', async () => {
  const c = (run, name, conclusion, startedAt, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, workflowName: 'gate', status, conclusion, startedAt, detailsUrl: `https://x/runs/${run}/job/${name.length}` });
  // The live shape: run 2 (the higher number) lost its test jobs to the rerun of run 1, and its aggregate started after every check of run 1.
  const rollup = [
    c(1, 'scope', 'SUCCESS', '2026-12-24T00:26:27Z'), c(2, 'scope', 'SUCCESS', '2026-12-24T00:28:08Z'),
    c(1, 'test 1/5', '', '2026-12-24T00:26:30Z', 'IN_PROGRESS'), c(2, 'test 1/5', 'CANCELLED', '2026-12-24T00:28:22Z'),
    c(2, 'gate', 'FAILURE', '2026-12-24T00:30:57Z'),
  ];
  const checks = (await gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]]).g.pr(3)).checks;
  assert.deepEqual(checks, { failing: [], pending: ['test 1/5'], cancelled: [] });
  // A newer run with cancelled jobs and no other run still running is as before: it fails and its cancel is rerun.
  const alone = rollup.filter(x => x.detailsUrl.includes('/runs/2/'));
  assert.deepEqual((await gh([['pr view', { state: 'OPEN', statusCheckRollup: alone }]]).g.pr(3)).checks, { failing: ['test 1/5', 'gate'], pending: [], cancelled: ['https://x/runs/2'], cut: [{ name: 'test 1/5' }] });
});

test('a failed check goes back for a fix at once, also while another check still runs', async () => {
  const w = (failing, pending = []) => builtins({ github: fakeHub({ pr: async () => view({ checks: { failing, pending, cancelled: [] } }) }) }).waits['github.pr.merged'](ctx());
  await assert.rejects(w([], ['shard 2']), e => e.landing === 'checks' && e.free && !e.checksFailed);
  await assert.rejects(w(['gate'], ['shard 2']), e => e.checksFailed && /checks failed on pull request 9: gate/.test(e.message));
  await assert.rejects(w(['gate', 'shard 4']), e => e.checksFailed && /checks failed on pull request 9: gate, shard 4/.test(e.message));
});

test('one github.pr.merged check reads the pull request once', async () => {
  const f = fake([plenty, ['compare/abc...main', { files: [] }], ['pr view', JSON.stringify({ state: 'OPEN', mergeable: 'MERGEABLE', statusCheckRollup: [], headRefOid: 'abc', baseRefName: 'main', files: [] })]]);
  const hub = github({ repo: 'o/r', run: viaPrView(f.run) });
  await assert.rejects(builtins({ github: hub }).waits['github.pr.merged'](ctx()), e => e.landing === 'checks');
  assert.equal(f.calls.filter(c => c.includes('commits/abc/check-runs')).length, 1, 'the checks of the head are read once');
});

test('the push and merge steps of an older runbook do nothing, and release passes its arguments', async () => {
  const seen = [];
  const hub = { push: async () => seen.push('push'), merge: async () => seen.push('merge'), release: async a => { seen.push(['release', a]); return 'u'; } };
  const { code } = builtins({ github: hub });
  await code['github.push'](ctx({ step: { cwd: '/w' } }));
  await code['github.pr.merge'](ctx({ step: { auto: true } }));
  await code['github.release'](ctx({ step: { tag: 'v2', notes: 'n' } }));
  assert.deepEqual(seen, [['release', { tag: 'v2', title: undefined, notes: 'n', target: undefined, ticket: 'T-1' }]]);
});

test('a wait check that throws stops the job as failed', async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'w', kind: 'wait', until: 'boom' }] };
  const res = await runJob(db, { run: 'r1', runbook, ticket: { id: 'T-1' }, waits: { boom: () => { throw new Error('checks failed: gate'); } } });
  assert.equal(res.state, 'failed');
  assert.match(res.error, /checks failed: gate/);
});

test('a GitHub server error leaves at once as a transient error and the call never sleeps; any other error is fatal', async () => {
  // Live 2026-12-08: one "Something went wrong while executing your query" reply failed a whole build.
  let n = 0;
  const flaky = () => { n++; throw new Error('gh exited 1: GraphQL: Something went wrong while executing your query on 2026-12-08T06:10:03Z.'); };
  const { g } = gh([['pulls?state=open', flaky]]);
  const t0 = Date.now();
  await assert.rejects(() => g.findPr('of/b-cd4a8a25abc2'), e => e.kind === 'transient');
  assert.equal(n, 1, 'one call, no inline retry');
  assert.ok(Date.now() - t0 < 1000, 'no inline sleep');
  const bad = gh([['pulls?state=open', new Error('gh exited 1: no such repository')]]);
  await assert.rejects(() => bad.g.findPr('of/b-cd4a8a25abc2'), e => /no such repository/.test(e.message) && e.kind === 'fatal');
});

test('a branch that repeats what main holds, or has no commit of its own, changes nothing against main', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const d = mkdtempSync(join(tmpdir(), 'empty-'));
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g(d, 'init', '-q', '--bare', '-b', 'main', 'remote.git'); g(d, 'clone', '-q', 'remote.git', 'repo');
  const repo = join(d, 'repo');
  g(repo, 'config', 'user.name', 'a'); g(repo, 'config', 'user.email', 'noreply@example.invalid');
  writeFileSync(join(repo, 'a.txt'), 'hi\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'base'); g(repo, 'push', '-q', 'origin', 'HEAD:main');
  // The branch repeats a fix that main merged after the branch started.
  g(repo, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2'); writeFileSync(join(repo, 'fix.txt'), 'fix\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'fix again');
  g(repo, 'checkout', '-q', 'main'); writeFileSync(join(repo, 'fix.txt'), 'fix\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'fix'); g(repo, 'push', '-q', 'origin', 'main');
  // A branch with no commit past the base changes nothing either.
  g(repo, 'branch', 'of/b-4ed39c7bac26', 'main');
  // A branch with a real change differs.
  g(repo, 'checkout', '-q', '-b', 'of/b-ad567e4e8cd1'); writeFileSync(join(repo, 'new.txt'), 'new\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'new');
  const real = github({ cwd: repo, base: 'main' });
  const differs = branch => real.changed({ branch, base: 'main', cwd: repo });
  assert.deepEqual([await differs('of/b-cd4a8a25abc2'), await differs('of/b-4ed39c7bac26'), await differs('of/b-ad567e4e8cd1')], [false, false, true]);
});

test('a merged pull request has its branch deleted', async () => {
  const { g, calls } = gh([['git/refs', new Error('gh: Reference does not exist (HTTP 422)')]]);
  await g.deleteBranch('of/b-cd4a8a25abc2'); // already gone: not an error
  assert.ok(calls.includes('gh api -X DELETE repos/o/r/git/refs/heads/of/b-cd4a8a25abc2'), calls.join('\n'));
  const gone = [];
  const w = builtins({ github: fakeHub({ slug: 'o/r', pr: async () => view({ state: 'merged', branch: 'of/b-cd4a8a25abc2' }), deleteBranch: async b => gone.push(b) }) }).waits['github.pr.merged'];
  assert.equal(await w(ctx()), 'https://github.com/o/r/pull/9');
  assert.deepEqual(gone, ['of/b-cd4a8a25abc2']);
});

test('only the one required check named in config decides', async () => {
  const run = (rollup, requiredCheck) => gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]], { requiredCheck }).g;
  const gate = c => ({ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: c });
  const lint = { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' };
  assert.equal((await run([gate('SUCCESS'), lint], 'gate').checks(3)).state, 'pass');
  assert.equal((await run([gate('FAILURE'), lint], 'gate').checks(3)).state, 'fail');
  assert.equal((await run([lint], 'gate').checks(3)).state, 'none', 'a missing required check has not run yet');
  assert.deepEqual((await run([gate('FAILURE'), lint], 'gate').pr(3)).checks.failing, ['gate'], 'the view counts only the required check');
  assert.equal((await run([gate('SUCCESS'), lint]).checks(3)).state, 'fail', 'no name: every check counts');
});

test('recent-merges-on-named-files: the adapter lists pull requests merged in the last 14 days that touched a named path', async () => {
  const now = Date.parse('2026-01-20T00:00:00Z');
  const { g, calls } = gh([['pr list', [
    { number: 11, title: 'Change the parser', files: [{ path: 'src/parse.mjs' }] },
    { number: 12, title: 'Docs only', files: [{ path: 'docs/readme.md' }] },
    { number: 13, title: 'Touch a folder file', files: [{ path: 'lib/util/x.mjs' }] },
  ]]]);
  assert.deepEqual(await g.recentMerges(['src/parse.mjs', 'lib/util'], { now }), [{ number: 11, title: 'Change the parser' }, { number: 13, title: 'Touch a folder file' }]);
  assert.ok(calls.some(c => c.includes('pr list --state merged --search merged:>=2026-01-06 --json number,title,files')));
  assert.deepEqual(await (gh([]).g).recentMerges([]), []);
});

test('the open pull requests on the engine branch prefix are listed, and a stray one is closed with a comment', async () => {
  const { g, calls } = gh([['pulls?state=open', [{ number: 7, head: { ref: 'of/b-cd4a8a25abc2' } }, { number: 8, head: { ref: 'feature/x' } }]]]);
  assert.deepEqual(await g.openPrs('of/'), [{ number: 7, head: 'of/b-cd4a8a25abc2' }]);
  await g.closePr(7, 'no live run');
  assert.ok(calls.some(c => c.startsWith('gh pr close 7 --comment no live run --repo o/r')));
});

test('the GitHub adapter reads the CI minutes and spend of a pull request head', async () => {
  const { g, calls } = gh([
    ['pr view 7', { headRefOid: 'abc123' }],
    ['actions/runs?head_sha=abc123', { workflow_runs: [{ id: 1, status: 'completed' }, { id: 2, status: 'completed' }, { id: 3, status: 'in_progress' }] }],
    ['actions/runs/1/timing', { run_duration_ms: 120_000, billable: { UBUNTU: { total_ms: 120_000 } } }],
    ['actions/runs/2/timing', { run_duration_ms: 60_000, billable: { MACOS: { total_ms: 60_000 } } }],
  ], { minuteCost: { UBUNTU: 0.01, MACOS: 0.1 } });
  assert.deepEqual(await g.ciUsage(7), { head: 'abc123', minutes: 3, cost: 0.12 });
  assert.ok(calls.includes('gh api repos/o/r/actions/runs?head_sha=abc123&per_page=100'), calls.join('\n'));
  assert.ok(!calls.some(c => c.includes('runs/3/timing')), 'a run still going is not counted');
});

test('CI minutes and spend go into the run record once the checks finish', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setPr('T-1#1', 9);
  const usage = async () => ({ head: 'abc', minutes: 4, cost: 0.032 });
  const wait = over => builtins({ github: fakeHub({ pr: async () => view({ head: 'abc', ...over }), ciUsage: usage }) }).waits['github.pr.merged'](ctx({ db, run: 'T-1#1' }));
  await assert.rejects(wait({ checks: { failing: [], pending: ['ci'], cancelled: [] } }), e => e.landing === 'checks');
  assert.equal(db.run('T-1#1').ci_minutes, null, 'nothing is read while checks run');
  await wait({ state: 'merged' });
  await wait({ state: 'merged' });
  assert.equal(db.run('T-1#1').ci_minutes, 4, 'the same head is counted once');
  assert.equal(db.run('T-1#1').ci_cost, 0.032);
});

test('a second run on the same head counts its own CI minutes', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build' });
  const hub = fakeHub({ pr: async () => view({ state: 'merged', head: 'abc' }), ciUsage: async () => ({ head: 'abc', minutes: 4, cost: 0.032 }) });
  for (const r of ['T-1#1', 'T-1#2']) {
    db.startRun({ id: r, ticket: 'T-1', job: 'build' }); db.setPr(r, 9);
    await builtins({ github: hub }).waits['github.pr.merged'](ctx({ db, run: r }));
    db.moveRun(r, ['running'], 'done');
  }
  assert.equal(db.run('T-1#2').ci_minutes, 4);
});

test('a failed check whose annotations name a billing refusal is a billing error, not failed checks', async () => {
  const red = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/11/job/22' };
  const note = message => [{ annotation_level: 'failure', message }];
  const billed = gh([['pr view', { statusCheckRollup: [red] }], ['check-runs/22/annotations', note('The job was not started because recent account payments have failed or your spending limit needs to be increased.')]]);
  const e = await billed.g.checks(3).catch(x => x);
  assert.equal(e.kind, 'billing');
  assert.ok(billed.calls.some(c => c.includes('api repos/o/r/check-runs/22/annotations')));
  // A failure with any other annotation stays failed checks.
  const plain = gh([['pr view', { statusCheckRollup: [red] }], ['check-runs/22/annotations', note('Process completed with exit code 1.')]]);
  assert.deepEqual(await plain.g.checks(3), { state: 'fail', failing: ['gate'], pending: [] });
});

test('the github.pr.merged wait reads a billing refusal in the failed checks', async () => {
  const red = { name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE' };
  const hub = fakeHub({ pr: async () => view({ checks: { failing: ['gate'], pending: [], cancelled: [] } }),
    checks: async () => { throw Object.assign(new Error('GitHub refused to run gate: spending limit'), { kind: 'billing' }); } });
  await assert.rejects(builtins({ github: hub }).waits['github.pr.merged'](ctx()), e => e.kind === 'billing');
});

test('the GitHub adapter re-runs the failed jobs of a pull request, and failed checks name the head', async () => {
  const red = (name, run) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://github.com/o/r/actions/runs/${run}/job/9${run}` });
  const green = { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/7/job/97' };
  const { g, calls } = gh([['pr view', { statusCheckRollup: [red('gate', 5), red('shard', 5), red('e2e', 6), green] }]]);
  await g.rerunFailed(3);
  assert.deepEqual(calls.filter(c => c.includes('run rerun')), ['gh run rerun 5 --failed --repo o/r', 'gh run rerun 6 --failed --repo o/r']);
  const hub = fakeHub({ pr: async () => view({ head: 'abc', checks: { failing: ['gate'], pending: [], cancelled: [] } }) });
  await assert.rejects(builtins({ github: hub }).waits['github.pr.merged'](ctx()), e => e.checksFailed && e.head === 'abc' && e.pr === 9);
});

test('the GitHub adapter reads the deploy of the merged commit, only when the config names an environment', async () => {
  const rows = [['pr view 7', { mergeCommit: { oid: 'm1' } }], ['deployments?sha=m1&environment=production', [{ id: 5 }, { id: 6 }]]];
  const read = (a, b) => gh([...rows, ['deployments/5/statuses', a], ['deployments/6/statuses', b]], { deploy: 'production' }).g.deploy(7);
  assert.equal(await read([{ state: 'success' }], [{ state: 'success' }]), 'success');
  assert.equal(await read([{ state: 'success' }], [{ state: 'in_progress' }]), 'pending');
  assert.equal(await read([{ state: 'success' }], [{ state: 'failure' }]), 'failure');
  assert.equal(await gh([...rows, ['deployments?sha=m1', []]], { deploy: 'production' }).g.deploy(7), 'pending', 'no deployment yet: still waiting');
  const none = gh([]);
  assert.equal(await none.g.deploy(7), null, 'no deploy named: nothing to wait for');
  assert.deepEqual(none.calls, []);
});

test('the github.deploy.done wait holds a run until the deploy of the merged commit is done, and fails it when the deploy failed', async () => {
  const wait = state => builtins({ github: fakeHub({ deploy: async () => state }) }).waits['github.deploy.done'](ctx());
  assert.equal(await wait(null), true, 'no deploy named: the wait is met at once');
  assert.equal(await wait('pending'), false);
  assert.equal(await wait('success'), true);
  await assert.rejects(wait('failure'), e => e.kind === 'fatal' && /deploy/.test(e.message));
  assert.equal(await builtins({ github: fakeHub({ deploy: async () => 'pending' }) }).waits['github.deploy.done'](ctx({ outputs: { x: 'no-change' } })), true, 'no pull request, no deploy');
});

test('a push the remote turned away is refused even when its output holds a network word; a lost connection stays transient', async () => {
  const hook = 'remote: error: hook declined\n ! [remote rejected] b -> b (pre-receive hook declined)\nerror: failed to push some refs\nnot ok fetch failed ECONNREFUSED HTTP 401';
  const denied = "remote: Permission to o/r.git denied to bot.\nfatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403";
  for (const out of [hook, denied]) {
    const { g } = gh([['git push', new Error(out)]]);
    await assert.rejects(g.push({ branch: 'b' }), e => e.kind === 'refused', out);
  }
  const { g } = gh([['git push', new Error('fatal: unable to access: Could not resolve host: github.com')]]);
  await assert.rejects(g.push({ branch: 'b' }), e => e.kind === 'transient');
});

test('the engine push runs no hook the agent planted in the repository', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, existsSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const d = mkdtempSync(join(tmpdir(), 'hook-'));
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g(d, 'init', '-q', '--bare', '-b', 'main', 'remote.git'); g(d, 'clone', '-q', 'remote.git', 'repo');
  const repo = join(d, 'repo');
  g(repo, 'config', 'user.name', 'a'); g(repo, 'config', 'user.email', 'noreply@example.invalid');
  writeFileSync(join(repo, 'a.txt'), 'hi\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'base'); g(repo, 'push', '-q', 'origin', 'HEAD:main');
  g(repo, 'checkout', '-q', '-b', 'of/u'); writeFileSync(join(repo, 'n.txt'), 'work\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'work');
  writeFileSync(join(repo, '.git/hooks/pre-push'), `#!/bin/sh\ntouch ${d}/ran\n`); chmodSync(join(repo, '.git/hooks/pre-push'), 0o755);
  await github({ cwd: repo, base: 'main' }).push({ branch: 'of/u' });
  assert.equal(g(join(d, 'remote.git'), 'rev-parse', '--verify', 'refs/heads/of/u').trim().length, 40);
  assert.equal(existsSync(join(d, 'ran')), false);
});

test('files that came in with a merge of main never count as the build\'s own changes: its diff, file list and change check read from the merge base', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const d = mkdtempSync(join(tmpdir(), 'merged-'));
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = (repo, file, text) => { writeFileSync(join(repo, file), text); g(repo, 'add', '.'); g(repo, 'commit', '-qm', `add ${file}`); };
  g(d, 'init', '-q', '--bare', '-b', 'main', 'remote.git'); g(d, 'clone', '-q', 'remote.git', 'repo');
  const repo = join(d, 'repo');
  g(repo, 'config', 'user.name', 'a'); g(repo, 'config', 'user.email', 'noreply@example.invalid');
  commit(repo, 'a.txt', 'base\n'); g(join(d, 'remote.git'), 'fetch', '-q', repo, '+HEAD:refs/heads/main');
  g(repo, 'checkout', '-q', '-b', 'of/m'); commit(repo, 'own.txt', 'work\n');
  g(repo, 'checkout', '-q', '-b', 'trunk', 'HEAD~1'); commit(repo, 'from-main.txt', 'other pull request\n'); g(join(d, 'remote.git'), 'fetch', '-q', repo, '+HEAD:refs/heads/main');
  g(repo, 'checkout', '-q', 'of/m'); g(repo, 'fetch', '-q', 'origin'); g(repo, 'merge', '-q', '--no-edit', 'origin/main');
  const hub = github({ cwd: repo, base: 'main' });
  assert.deepEqual(await hub.changedFiles({ branch: 'of/m' }), ['own.txt']);
  const text = await hub.diff({ branch: 'of/m' });
  assert.match(text, /add own\.txt/);
  assert.doesNotMatch(text, /from-main/);
  assert.equal(await hub.changed({ branch: 'of/m' }), true);
});

// A failed check's log names the failing tests; the redo text carries them.
const NODE_LOG = [
  'test (ubuntu-latest, 22)\tRun tests\t2026-12-10T10:00:00.0000000Z ✔ other test (1.2ms)',
  'test (ubuntu-latest, 22)\tRun tests\t2026-12-10T10:00:01.0000000Z ✖ the kernel imports only leaves (3.4ms)',
  'test (ubuntu-latest, 22)\tRun tests\t2026-12-10T10:00:02.0000000Z ✖ failing tests:',
  'test (ubuntu-latest, 22)\tRun tests\t2026-12-10T10:00:02.0000000Z test at tests/import-graph.test.mjs:12:1',
  'test (ubuntu-latest, 22)\tRun tests\t2026-12-10T10:00:02.0000000Z ✖ the kernel imports only leaves (3.4ms)',
  'test (ubuntu-latest, 22)\tRun tests\t2026-12-10T10:00:03.0000000Z not ok 4 - second one',
  'test (ubuntu-latest, 22)\tRun tests\t2026-12-10T10:00:04.0000000Z FAIL tests/other.test.mjs',
].join('\n');

test('failed test names and files are read out of a CI log, once each, at most 20', async () => {
  const { failedTestsIn } = await import('../adapters/github.mjs');
  const got = failedTestsIn(NODE_LOG);
  assert.deepEqual(got.map(t => t.name), ['the kernel imports only leaves', 'second one', 'tests/other.test.mjs']);
  assert.equal(got[0].file, 'tests/import-graph.test.mjs');
  assert.equal(got[2].file, 'tests/other.test.mjs');
  assert.equal(failedTestsIn(Array.from({ length: 50 }, (_, i) => `✖ t${i}`).join('\n')).length, 20);
  assert.deepEqual(failedTestsIn(''), []);
});

test('the GitHub adapter reads the failed jobs logs of a pull request', async () => {
  const red = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/95' };
  const { g, calls } = gh([['pr view', { statusCheckRollup: [red] }], ['run view 5 --log-failed', NODE_LOG]]);
  const got = await g.failedTests(3);
  assert.equal(got[0].name, 'the kernel imports only leaves');
  assert.ok(calls.some(c => c.includes('run view 5 --log-failed')));
  const bad = gh([['pr view', { statusCheckRollup: [red] }], ['run view', new Error('boom')]]);
  assert.deepEqual(await bad.g.failedTests(3), []);
});

test('the log of a failed job is read once: a rerun, an empty log and a failed read are read again', async () => {
  let job = 95, log = '';
  const red = () => ({ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://github.com/o/r/actions/runs/5/job/${job}` });
  const { g, calls } = gh([['pr view', () => JSON.stringify({ statusCheckRollup: [red()] })], ['run view 5 --log-failed', () => log]]);
  const reads = () => calls.filter(c => c.includes('--log-failed')).length;
  assert.deepEqual(await g.failedTests(3), []);
  log = NODE_LOG;
  assert.equal((await g.failedTests(3)).length, 3);
  assert.equal(reads(), 2);
  assert.match(await g.failedLog(3), /second one/);
  assert.equal((await g.failedTests(3)).length, 3);
  assert.equal(reads(), 2);
  job = 96;
  assert.equal((await g.failedTests(3)).length, 3);
  assert.equal(reads(), 3);
  // Main's check: read once for one failed check, and each time when the caller names none.
  for (const id of [7, 7, 8, undefined, undefined]) assert.equal((await g.runFailures(5, id)).tests.length, 3);
  assert.equal(reads(), 7);
});

test('the store of failed logs shares one read, drops the oldest over its size, and keeps no fault', async () => {
  const { logStore } = await import('../adapters/github.mjs');
  const asked = [];
  const read = logStore(async run => { asked.push(run); if (run === 'bad') throw new Error('gone'); return run === 'big' ? 'x'.repeat(11) : 'x'.repeat(4); }, 10);
  await Promise.all([read('1', ['a']), read('1', ['a'])]);
  assert.deepEqual(asked, ['1']);
  await read('2', ['b']); await read('1', ['a']); await read('3', ['c']);
  await read('1', ['a']); await read('2', ['b']);
  assert.deepEqual(asked, ['1', '2', '3', '2']);
  await read('big', ['d']); await read('big', ['d']);
  for (let i = 0; i < 2; i++) await assert.rejects(read('bad', ['e']), /gone/);
  assert.deepEqual(asked.slice(4), ['big', 'big', 'bad', 'bad']);
});

test('recent-merges-on-named-files: 150 merges in the window are all searched, not only the newest 100', async () => {
  const now = Date.parse('2026-01-20T00:00:00Z');
  const search = all => ['pr list --state merged', line => {
    const [, lo, hi] = /merged:(?:>=)?(\d{4}-\d\d-\d\d)(?:\.\.(\S+?))?(?:\s|$)/.exec(line);
    const t = p => p.mergedAt;
    return JSON.stringify(all.filter(p => t(p).slice(0, 10) >= lo && (!hi || t(p) <= (hi.length === 10 ? `${hi}T99` : hi))).sort((a, b) => t(b).localeCompare(t(a)) || b.number - a.number).slice(0, 100));
  }];
  // Spread over days: number 1 the oldest (Jan 7) and the only one that touches the path.
  const spread = Array.from({ length: 150 }, (_, i) => ({ number: i + 1, title: `t${i + 1}`, mergedAt: `2026-01-${String(7 + Math.floor(i / 12)).padStart(2, '0')}T10:00:00Z`, files: [{ path: i === 0 ? 'src/old.mjs' : 'x.md' }] }));
  assert.deepEqual(await gh([search(spread)]).g.recentMerges(['src/old.mjs'], { now }), [{ number: 1, title: 't1' }]);
  // 140 on one day (Jan 15, a minute apart) with 10 older: the next page must start at the oldest time, not at the day.
  const busy = Array.from({ length: 150 }, (_, i) => ({ number: i + 1, title: `t${i + 1}`, mergedAt: i < 10 ? `2026-01-${String(7 + i % 5).padStart(2, '0')}T10:00:00Z` : `2026-01-15T${String(Math.floor(i / 60) + 8).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`, files: [{ path: i === 0 ? 'src/old.mjs' : 'x.md' }] }));
  const day = await gh([search(busy)]).g.recentMerges(['src/old.mjs'], { now });
  assert.deepEqual([...day], [{ number: 1, title: 't1' }]);
  assert.equal(day.from, undefined);
});

test('recent-merges-on-named-files: a full page of one second ends the list and names the date reached', async () => {
  const now = Date.parse('2026-01-20T00:00:00Z');
  const same = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: `t${i + 1}`, mergedAt: '2026-01-15T10:00:00Z', files: [{ path: i === 0 ? 'src/a.mjs' : 'x.md' }] }));
  const { g, calls } = gh([['pr list --state merged', () => JSON.stringify(same)]]);
  const got = await g.recentMerges(['src/a.mjs'], { now });
  assert.deepEqual([...got], [{ number: 1, title: 't1' }]);
  assert.equal(got.from, '2026-01-15');
  assert.equal(calls.filter(c => c.includes('pr list --state merged')).length, 2);
});

test('the merged pull requests of the last days are listed once in five minutes, and a failed list is asked again', async () => {
  let fail = true;
  const { g, calls } = gh([['pr list --state merged', () => { if (fail) throw new Error('boom'); return JSON.stringify([{ number: 4, title: 'one', files: [{ path: 'src/a.mjs' }] }]); }]]);
  const now = Date.parse('2026-12-25T08:00:00Z'), lists = () => calls.filter(c => c.includes('pr list --state merged')).length;
  await assert.rejects(g.recentMerges(['src/a.mjs'], { now }));
  fail = false;
  const before = lists();
  assert.deepEqual(await g.recentMerges(['src/a.mjs'], { now }), [{ number: 4, title: 'one' }]);
  assert.deepEqual(await g.recentMerges(['src/b.mjs'], { now: now + 299_000 }), []);
  assert.equal(lists(), before + 1);
  await g.recentMerges(['src/a.mjs'], { now: now + 300_000 });
  assert.equal(lists(), before + 2);
});

test('the checks-failed error carries the failing tests, and a failed log read falls back to none', async () => {
  const pr = async () => view({ head: 'abc', checks: { failing: ['gate'], pending: [], cancelled: [] } });
  const tests = [{ name: 'the kernel imports only leaves', file: 'tests/import-graph.test.mjs' }];
  await assert.rejects(builtins({ github: fakeHub({ pr, failedTests: async () => tests }) }).waits['github.pr.merged'](ctx()), e => e.checksFailed && e.failedTests.length === 1 && e.failedTests[0].file === 'tests/import-graph.test.mjs');
  await assert.rejects(builtins({ github: fakeHub({ pr, failedTests: async () => { throw new Error('no log'); } }) }).waits['github.pr.merged'](ctx()), e => e.checksFailed && e.kind === 'checks-failed' && e.failedTests.length === 0);
  await assert.rejects(builtins({ github: fakeHub({ pr }) }).waits['github.pr.merged'](ctx()), e => e.checksFailed && e.failedTests.length === 0);
});

test('a merged pull request is held by its merge commit and the oldest version tag that holds it', async () => {
  const status = { v1: 'behind', 'v1.10.0': 'ahead', 'v1.9.0': 'identical', 'v1.8.0': 'behind' };
  const tags = ['v1.9.0', 'app', 'v1.10.0', 'v1.8.0'].map(name => ({ name }));
  const compare = line => JSON.stringify({ status: status[line.split('...').at(-1)] });
  const { g, calls } = gh([['mergeCommit', { mergeCommit: { oid: 'c0ffee' } }], ['/tags?', tags], ['/compare/', compare]]);
  assert.deepEqual(await g.mergedIn(12), { commit: 'c0ffee', version: '1.9.0' });
  assert.deepEqual(calls.filter(c => c.includes('/compare/')).map(c => c.split('...').at(-1)), ['v1.10.0', 'v1.9.0', 'v1.8.0'], 'newest first, until a tag does not hold it');
  assert.deepEqual(await gh([['mergeCommit', { mergeCommit: { oid: 'c0ffee' } }], ['/tags?', new Error('HTTP 500')]]).g.mergedIn(12), { commit: 'c0ffee', version: null }, 'a release read that fails keeps the commit');
  assert.equal(await gh([['mergeCommit', { mergeCommit: null }]]).g.mergedIn(12), null);
  assert.equal(await gh([['/tags?', [{ name: 'v2.0.0' }]], ['/compare/', { status: 'behind' }]]).g.releaseOf('c0ffee'), null);
});

test('the close step of page work reads a merge commit, whether a page commit holds it, and when it was made', async () => {
  const { g } = gh([['mergeCommit', { mergeCommit: { oid: 'c0ffee' } }], ['/compare/', { status: 'ahead' }], ['/commits/c0ffee', { commit: { committer: { date: '2026-12-21T02:29:17Z' } } }]]);
  assert.equal(await g.mergeCommit(12), 'c0ffee');
  assert.equal(await g.holds('c0ffee', 'beef'), true);
  assert.equal(await g.commitTime('c0ffee'), '2026-12-21T02:29:17Z');
  assert.equal(await gh([['mergeCommit', { mergeCommit: null }]]).g.mergeCommit(12), null);
});

// The Mac app's repository has no tags: app.yml builds each change on main into the app release, and its log prints the feed it
// writes ({"version": ..., "build": ...}), the version the app's fault reports carry. Builds 54 and 55 are both 0.44.8.
const appRuns = { 4: ['d4', '0.44.11', '56'], 3: ['d3', '0.44.8', '55'], 2: ['d2', '0.44.8', '54'], 1: ['d1', '0.42.2', '53'] };
const appRepo = (holds, runs = appRuns) => [
  ['/actions/workflows/app.yml/runs?', { workflow_runs: Object.entries(runs).reverse().map(([id, [head_sha]]) => ({ id: Number(id), head_sha })) }],
  ['/compare/', line => JSON.stringify({ status: holds.includes(line.split('...').at(-1)) ? 'ahead' : 'behind' })],
  ['/logs', line => { const [, v, b] = runs[Number(/jobs\/1(\d+)\/logs/.exec(line)[1])]; return `2026-12-19T22:30:00Z {"version": "${v}", "build": "${b}", "sha256": "e"}\n`; }],
  ['/jobs', line => { const id = /runs\/(\d+)\/jobs/.exec(line)[1]; return JSON.stringify({ jobs: [{ id: 100 + Number(id) }] }); }],
];

test('a fix in a repository released by a workflow is in the first app version after the build before it, and a fix no run holds starts that workflow', async () => {
  const app = (holds, opts) => gh([['mergeCommit', { mergeCommit: { oid: 'f1x' } }], ...appRepo(holds)], { releaseWorkflow: 'app.yml', base: 'origin/main', ...opts });
  const { g, calls } = app(['d4', 'd3', 'd2']);
  assert.deepEqual(await g.mergedIn(12), { commit: 'f1x', version: '0.44.8' }, 'build 54 holds it, and the build before it was 0.42.2');
  assert.ok(calls.some(c => c.includes('/actions/workflows/app.yml/runs?status=success&per_page=30&branch=main')), calls.join('\n'));
  assert.ok(!calls.some(c => c.includes('/tags?')), 'no version tag is read');
  assert.equal(await app(['d4', 'd3']).g.releaseOf('f1x'), '0.44.11', 'build 55 shares 0.44.8 with build 54, which lacks the fix');
  assert.equal(await app([]).g.releaseOf('f1x'), null, 'no app build holds it yet');
  const n = app(['d4']);
  await n.g.releaseOf('f1x');
  await n.g.releaseOf('f1x');
  assert.equal(n.calls.filter(c => c.includes('/logs')).length, 2, 'each run\'s version is read once');
  const s = app([]);
  await s.g.startRelease();
  assert.ok(s.calls.includes('gh workflow run app.yml --ref main --repo o/r'), s.calls.join('\n'));
  assert.ok(!s.calls.some(c => c.includes('release.yml')));
});

test('a pull request\'s changed paths are read, and the release workflow is started on the base branch', async () => {
  const { g } = gh([['--json files', { files: [{ path: 'src/a.mjs' }, { path: 'mac/Pane.swift' }] }]]);
  assert.deepEqual(await g.files(12), ['src/a.mjs', 'mac/Pane.swift']);
  const based = gh([], { base: 'origin/main' });
  await based.g.startRelease();
  assert.ok(based.calls.includes('gh workflow run release.yml --ref main --repo o/r'), based.calls.join('\n'));
});

test('every open pull request is listed with its head, base and status contexts, and its head is fetched by number', async () => {
  const { g, calls } = gh([['pulls?state=open', [{ number: 9, head: { ref: 'desk/x', sha: 'f'.repeat(40) }, base: { ref: 'main' } }]], ['/status?', { statuses: [{ context: 'public-scan', state: 'success' }] }]]);
  assert.deepEqual(await g.prHeads(), [{ number: 9, branch: 'desk/x', commit: 'f'.repeat(40), base: 'main', contexts: ['public-scan'] }]);
  await g.fetchPr(9);
  assert.ok(calls.includes('git fetch --quiet origin +refs/pull/9/head:refs/remotes/origin/pull/9'));
});

test('whether a pull request of any repository is merged is read from the API', async () => {
  const { g, calls } = gh([['api repos/o/app/pulls/72', { merged: false }]]);
  assert.equal(await g.merged('o/app#72'), false);
  assert.ok(calls.includes('gh api repos/o/app/pulls/72'));
  assert.equal(await gh([['api repos/o/app/pulls/72', {}]]).g.merged('o/app#72'), null);
});

test('a rerun of a check that already runs is a rerun that worked: the call does not fail', async () => {
  const red = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/95' };
  const busy = new Error('gh exited 1: failed to rerun: HTTP 403: This workflow is already running (https://api.github.com/repos/o/r/actions/runs/5/rerun-failed-jobs)');
  await gh([['pr view', { statusCheckRollup: [red] }], ['run rerun', busy]]).g.rerunFailed(3);
  // Any other refusal still fails.
  const other = gh([['pr view', { statusCheckRollup: [red] }], ['run rerun', new Error('gh exited 1: HTTP 404: Not Found')]]);
  await assert.rejects(other.g.rerunFailed(3), /Not Found/);
});

test('archived reads whether GitHub keeps the repository read only', async () => {
  assert.equal(await gh([['api repos/o/r', { archived: true }]]).g.archived(), true);
  assert.equal(await gh([['api repos/o/r', { archived: false }]]).g.archived(), false);
  assert.equal(await github({ run: fake([]).run }).archived(), false, 'no repository: nothing to hold');
});

test('the GitHub adapter reads a branch\'s tip and every pull request that had it as head', async () => {
  const { g } = gh([['git/ref/heads/of/b-cd4a8a25abc2', { object: { sha: 'a1' } }], ['pr list --head of/b-cd4a8a25abc2 --state all', [{ number: 1, state: 'MERGED', headRefOid: 'a1' }]]]);
  assert.deepEqual(await g.branchFacts('of/b-cd4a8a25abc2'), { tip: 'a1', prs: [{ number: 1, state: 'MERGED', head: 'a1' }] });
});

// A used-up Actions budget (live, 2026-12-23): no step ran, and the annotation names the budget. No fault, no question per run.
const BUDGET_NOTE = 'The job was not started because an Actions budget is preventing further use.';
const budgetHub = (log = []) => fakeHub({ pr: async () => view({ checks: { failing: ['gate'], pending: [], cancelled: [] } }), rerunFailed: async n => log.push(n),
  checks: async () => { throw Object.assign(new Error(`GitHub refused to run gate: ${BUDGET_NOTE}`), { kind: 'billing', budget: true }); } });
const budgetCtx = (db, id) => { db.upsertTicket({ id, title: id, source: 'local', job: 'build', intent: 'open' }); db.setPr(`${id}#1`, 9); return { db, run: `${id}#1`, ticket: db.ticket(id), outputs: { ...pr }, step: {} }; };

test('a check with no steps and a budget annotation leaves the run waiting: no fault, no build step, no question of its own', async () => {
  const red = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/11/job/22' };
  const budget = gh([['pr view', { statusCheckRollup: [red] }], ['check-runs/22/annotations', [{ annotation_level: 'failure', message: BUDGET_NOTE }]]]);
  const e = await budget.g.checks(3).catch(x => x);
  assert.equal(e.budget, true);
  const db = open(':memory:'), c = budgetCtx(db, 'T-1');
  assert.equal(await builtins({ github: budgetHub() }).waits['github.pr.merged'](c), false);
  assert.deepEqual(c.said, { pr: 9, on: 'budget' });
  assert.ok(c.soon > 0);
  assert.equal(db.alarms().filter(a => a.key === 'budget:actions').length, 1);
});

test('a job with no steps for another reason is still read as a failed check', async () => {
  const red = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/11/job/22' };
  const other = gh([['pr view', { statusCheckRollup: [red] }], ['check-runs/22/annotations', [{ annotation_level: 'failure', message: 'The runner lost communication with the server.' }]]]);
  assert.deepEqual(await other.g.checks(3), { state: 'fail', failing: ['gate'], pending: [] });
  const db = open(':memory:'), c = budgetCtx(db, 'T-1');
  const hub = fakeHub({ pr: async () => view({ checks: { failing: ['gate'], pending: [], cancelled: [] } }) });
  hub.checks = async () => ({ state: 'fail', failing: ['gate'], pending: [] });
  await assert.rejects(builtins({ github: hub }).waits['github.pr.merged'](c), e => e.kind === 'checks-failed');
  assert.equal(db.alarms().length, 0);
});

test('ten budget refusals give one alarm and one question', async () => {
  const db = open(':memory:'), posted = [];
  const w = builtins({ github: budgetHub(), tracker: { comment: async id => posted.push(id) } }).waits['github.pr.merged'];
  for (let i = 1; i <= 10; i++) assert.equal(await w(budgetCtx(db, `T-${i}`)), false);
  const alarms = db.alarms().filter(a => a.key === 'budget:actions');
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /Actions budget is used up\. 10 pull requests wait/);
  assert.equal(db.tickets().flatMap(t => db.entries(t.id, 'question')).length, 1);
});

test('when checks start again the alarm clears and every waiting pull request runs its checks again, the oldest first', async () => {
  const db = open(':memory:'), log = [];
  let now = 1_000_000;
  db.now = () => now;
  const refused = builtins({ github: budgetHub(log) }).waits['github.pr.merged'];
  for (const i of [1, 2, 3]) { await refused(budgetCtx(db, `T-${i}`)); now += 1000; }
  assert.deepEqual(log, [], 'no probe before 15 minutes');
  now += 15 * 60_000;
  await refused(budgetCtx(db, 'T-2'));
  assert.deepEqual(log, [9], 'any waiting run that is looked at starts the probe, once');
  await refused(budgetCtx(db, 'T-1'));
  assert.deepEqual(log, [9], 'no second probe while one runs');
  // Its checks now run (pending) after the settle time: the others start again.
  now += 61_000;
  const running = fakeHub({ pr: async () => view({ checks: { failing: [], pending: ['gate'], cancelled: [] } }), rerunFailed: async n => log.push(`again ${n}`) });
  const c = budgetCtx(db, 'T-2');
  await assert.rejects(builtins({ github: running }).waits['github.pr.merged'](c), e => e.landing === 'checks');
  assert.equal(log.length, 3, 'the two others run again');
  assert.equal(db.alarms().filter(a => a.key === 'budget:actions').length, 0, 'the alarm is cleared');
});

// Replay of a run that stopped on "checks failed" (live, 2026-12-23): two fix rounds for real failures, then a third push whose job
// never started because the Actions budget was used up (no steps, the annotation names the budget). The run waits: no fault, no
// third fix round, no question to the owner.
test('a budget refusal after two fix rounds leaves the run waiting, never "checks failed"', async () => {
  const red = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/11/job/22' };
  const live = gh([['pr view', { statusCheckRollup: [red] }], ['check-runs/22/annotations', [{ path: '.github', annotation_level: 'failure', message: BUDGET_NOTE }]]]);
  const db = open(':memory:'), c = budgetCtx(db, 'T-1');
  for (const n of [1, 2]) db.addEntry({ ticket: 'T-1', kind: 'instruction', key: `redo:T-1#1:build/merged:${n}`, body: { text: "The pull request's checks failed. Fix it." } });
  const hub = fakeHub({ pr: async () => view({ checks: { failing: ['gate'], pending: [], cancelled: [] } }), checks: n => live.g.checks(n) });
  assert.equal(await builtins({ github: hub }).waits['github.pr.merged'](c), false);
  assert.deepEqual(c.said, { pr: 9, on: 'budget' });
  assert.equal(db.entries('T-1', 'instruction').length, 2, 'no third fix round');
});

// Replay of a run that stopped on "checks failed on pull request 56: ci" (live, 2026-12-23): six jobs (ci, example, four test jobs) all
// refused for the Actions budget within seconds, after two fix rounds. The run waits: no fault, no third fix round, no question of its own.
test('six budget-refused jobs after two fix rounds leave the run waiting, never "checks failed"', async () => {
  const names = ['ci', 'example', 'test (20)', 'test (22)', 'test (24)', 'test (26)'];
  const rows = names.map((name, i) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://github.com/o/r/actions/runs/11/job/${30 + i}` }));
  const notes = Object.fromEntries(rows.map((_, i) => [`check-runs/${30 + i}/annotations`, [{ path: '.github', annotation_level: 'failure', message: BUDGET_NOTE }]]));
  const live = gh([['pr view', { statusCheckRollup: rows }], ...Object.entries(notes)]);
  const db = open(':memory:'), c = budgetCtx(db, 'T-1');
  for (const n of [1, 2]) db.addEntry({ ticket: 'T-1', kind: 'instruction', key: `redo:T-1#1:build/merged:${n}`, body: { text: "The pull request's checks failed. Fix it." } });
  const hub = fakeHub({ pr: async () => view({ checks: { failing: names, pending: [], cancelled: [] } }), checks: n => live.g.checks(n) });
  assert.equal(await builtins({ github: hub }).waits['github.pr.merged'](c), false);
  assert.deepEqual(c.said, { pr: 9, on: 'budget' });
  assert.equal(db.entries('T-1', 'instruction').length, 2, 'no third fix round');
});

// The hold's own pass (OSS-4455): the ticket that carries the question is never looked at, so the engine starts the probe itself.
const { budgetPass, BUDGET_LOOK_MS, BUDGET_SETTLE_MS, BUDGET_OVER } = await import('../src/actions-budget.mjs');
const { resumesIntoWork } = await import('../src/router.mjs');
const budgetState = db => JSON.parse(db.kv('budget:actions'));

test('one waiting ticket that carries the open question still has its check run again after 15 minutes', async () => {
  const db = open(':memory:'), log = [];
  let now = 1_000_000;
  db.now = () => now;
  const c = budgetCtx(db, 'T-1');
  await builtins({ github: budgetHub(log) }).waits['github.pr.merged'](c);
  assert.equal(db.entries('T-1', 'question').length, 1, 'it carries the question');
  const pass = () => budgetPass(db, { rerun: async (id, n) => log.push(`${id}:${n}`), view: async () => 'running' });
  now += BUDGET_LOOK_MS - 1000;
  await pass();
  assert.deepEqual(log, [], 'not before 15 minutes');
  now += 1000;
  await pass();
  assert.deepEqual(log, ['T-1:9'], 'the engine starts the probe with no look at the ticket');
  assert.equal(budgetState(db).probe.ticket, 'T-1');
});

test('checks that start again clear the alarm, close the question and run the checks of the others', async () => {
  const db = open(':memory:'), log = [];
  let now = 1_000_000;
  db.now = () => now;
  const refused = builtins({ github: budgetHub() }).waits['github.pr.merged'];
  for (const i of [1, 2, 3]) { await refused(budgetCtx(db, `T-${i}`)); now += 1000; }
  const rerun = async (id, n) => log.push(`${id}:${n}`);
  now += BUDGET_LOOK_MS;
  await budgetPass(db, { rerun, view: async () => 'refused' });
  assert.deepEqual(log, ['T-1:9']);
  now += BUDGET_SETTLE_MS;
  await budgetPass(db, { rerun, view: async () => 'refused' });
  assert.equal(budgetState(db).probe, null, 'refused again: the next probe is 15 minutes later');
  now += BUDGET_LOOK_MS;
  await budgetPass(db, { rerun, view: async () => 'refused' });
  assert.equal(log.length, 2);
  now += BUDGET_SETTLE_MS;
  await budgetPass(db, { rerun, view: async () => 'started' });
  assert.deepEqual(log.slice(2), ['T-2:9', 'T-3:9'], 'the others run again, the oldest first');
  assert.equal(db.alarms().filter(a => a.key === 'budget:actions').length, 0);
  assert.equal(db.openQuestion('T-1'), null, 'the question is closed');
  assert.ok(db.eventSeen('T-2', 0, [BUDGET_OVER]), 'the waiting runs are woken');
});

test('a waiting run is resumed no more than once in 15 minutes and takes no slot', async () => {
  const db = open(':memory:');
  let now = 1_000_000;
  db.now = () => now;
  const c = budgetCtx(db, 'T-1');
  await builtins({ github: budgetHub() }).waits['github.pr.merged'](c);
  const u = c.until;
  assert.deepEqual(u.events, [BUDGET_OVER], 'no merge or finished check beside it wakes the run');
  assert.equal(u.recheck, false, 'no recheck of the controller');
  assert.equal(u.at, now + BUDGET_LOOK_MS);
  db.setStep(c.run, 'wait', 'waiting', { until: u });
  assert.equal(resumesIntoWork(db, { id: c.run }, { id: 'wait', output: { until: u } }), false, 'a wait that only looks holds no slot');
});

test('a ticket with its own open question about the budget joins the hold', async () => {
  const db = open(':memory:'), log = [];
  let now = 1_000_000;
  db.now = () => now;
  const c = budgetCtx(db, 'T-9');
  db.startRun({ id: 'T-9#1', ticket: 'T-9', job: 'build' });
  const { raise } = await import('../src/questions.mjs');
  await raise(db, 'T-9', { need: { kind: 'ticket' }, text: 'Is the Actions budget fixed?', body: 'Checks fail with the Actions budget message.', choices: [{ label: 'Try again', description: 'Run the checks again.' }, { label: 'Drop it', description: 'Stop.' }], class: 'money', suggestion: 'Try again', evidence: 'x' }, {}, {});
  assert.ok(db.openQuestion('T-9'));
  await budgetPass(db, { rerun: async () => {}, view: async () => 'running' });
  assert.equal(db.openQuestion('T-9'), null, 'its question closes');
  assert.ok(db.entries('T-9', 'note').some(n => /closed/.test(n.body.text)), 'with a note');
  assert.deepEqual(budgetState(db).waiting.map(w => w.ticket), ['T-9']);
  assert.equal(db.alarms().filter(a => a.key === 'budget:actions').length, 1);
  assert.ok(c);
});

test('a hold that joins while the pass waits on its rerun is not lost, and the round is not reset', async () => {
  const db = open(':memory:');
  let now = 1_000_000;
  db.now = () => now;
  const refused = builtins({ github: budgetHub() }).waits['github.pr.merged'];
  await refused(budgetCtx(db, 'T-1'));
  const round = budgetState(db).round;
  assert.notEqual(round, null);
  now += BUDGET_LOOK_MS;
  await budgetPass(db, { rerun: async () => { await refused(budgetCtx(db, 'T-2')); }, view: async () => 'running' });
  const s = budgetState(db);
  assert.deepEqual(s.waiting.map(w => w.ticket).sort(), ['T-1', 'T-2'], 'the ticket that joined during the await stays');
  assert.equal(s.round, round, 'the round is kept, so the money question is not raised again');
  assert.equal(s.probe.ticket, 'T-1');
});

// OSS-4707 replay (pull request 876): the required check is the aggregate `gate` alone. A description edit seconds after a push cut the
// first run off; its aggregate failed in 3 seconds with its test jobs cancelled, and the newer run had not shown a check yet. The
// build was sent to a fix round for a failure no code caused, twice. The cut run is named so it runs again, and no fix round is sent.
test('a failed aggregate beside cancelled jobs that are not required checks names its run to run again (replay of a stopped run)', async () => {
  const c = (name, conclusion, run = 1) => ({ __typename: 'CheckRun', name, workflowName: 'gate', status: 'COMPLETED', conclusion, detailsUrl: `https://x/runs/${run}/job/${name.length}` });
  const rollup = [c('scope', 'SUCCESS'), c('test (macos-latest, 24, 1/1)', 'CANCELLED'), c('gate', 'FAILURE')];
  const g = gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]], { requiredCheck: 'gate' }).g;
  const checks = (await g.pr(3)).checks;
  assert.deepEqual(checks.cancelled, ['https://x/runs/1']);
  assert.deepEqual(checks.failing, ['gate']);
});

// Replay of a stopped landing: two test jobs hit their 15 minute limit and the required check ended red. The jobs and the minutes they ran reach the agent.
test('jobs cancelled at their time limit are named with the minutes they ran, and a run a newer commit replaced names none', async () => {
  const c = (name, conclusion, end, run = 1) => ({ __typename: 'CheckRun', name, workflowName: 'ci', status: 'COMPLETED', conclusion, startedAt: '2026-12-26T23:25:00Z', completedAt: end, detailsUrl: `https://x/runs/${run}/job/${name.length}` });
  const rollup = [c('test (a)', 'CANCELLED', '2026-12-26T23:40:00Z'), c('test (bb)', 'CANCELLED', '2026-12-26T23:40:10Z'), c('ci', 'FAILURE', '2026-12-26T23:40:20Z')];
  const checks = (await gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]], { requiredCheck: 'ci' }).g.pr(3)).checks;
  assert.deepEqual(checks.failing, ['ci']);
  assert.deepEqual(checks.cut, [{ name: 'test (a)', minutes: 15 }, { name: 'test (bb)', minutes: 15 }]);
  // A newer run of the workflow is still going: the cut run speaks for nothing.
  const going = [...rollup, { ...c('test (a)', '', '', 2), status: 'IN_PROGRESS' }];
  const none = (await gh([['pr view', { state: 'OPEN', statusCheckRollup: going }]], { requiredCheck: 'ci' }).g.pr(3)).checks;
  assert.equal('cut' in none, false);
});

test('a required check with no entry at the head is named as missing, and a present one is not', async () => {
  const pr = (rollup, requiredCheck) => gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]], { requiredCheck }).g.pr(3);
  const lint = { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' };
  assert.deepEqual((await pr([lint], 'gate')).checks.missing, ['gate']);
  assert.equal('missing' in (await pr([lint, { ...lint, name: 'gate' }], 'gate')).checks, false);
});

// The aggregate `gate` job reports only after its test jobs end, so while they run it has no entry at the head. That is a wait on
// the running jobs, not a check that never started: it is pending, and the alarm of an hour's wait names the running checks.
test('a required aggregate with no entry while the other checks of the head still run is pending, not missing', async () => {
  const pr = rollup => gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]], { requiredCheck: 'gate' }).g.pr(3);
  const job = (name, status, conclusion) => ({ __typename: 'CheckRun', name, status, conclusion });
  const running = (await pr([job('scope', 'COMPLETED', 'SUCCESS'), job('test (ubuntu-latest, 24, 1/5)', 'IN_PROGRESS', null)])).checks;
  assert.equal('missing' in running, false);
  assert.deepEqual(running.pending, ['test (ubuntu-latest, 24, 1/5)', 'gate']);
  assert.deepEqual(running.running, ['test (ubuntu-latest, 24, 1/5)']);
  const none = (await pr([job('scope', 'COMPLETED', 'SUCCESS')])).checks;
  assert.deepEqual(none.missing, ['gate']);
  assert.deepEqual(none.pending, []);
});

// Only `gate` is required. A queued job that no rule requires used to be in neither list, so the pull request read as green and its agent was
// started to merge, which GitHub refused while the job had not ended.
test('a queued check of the newest commit that no rule requires keeps the pull request pending', async () => {
  const pr = rollup => gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]], { requiredCheck: 'gate' }).g.pr(3);
  const job = (name, status, conclusion) => ({ __typename: 'CheckRun', name, status, conclusion });
  const queued = (await pr([job('gate', 'COMPLETED', 'SUCCESS'), job('test (macos-latest, 24)', 'QUEUED', null)])).checks;
  assert.deepEqual(queued.pending, ['test (macos-latest, 24)']);
  assert.deepEqual(queued.failing, []);
  assert.deepEqual((await pr([job('gate', 'COMPLETED', 'SUCCESS'), job('test (macos-latest, 24)', 'COMPLETED', 'SUCCESS')])).checks.pending, []);
});

// A push that cuts off a run starts a newer run of the same workflow. The cut run's aggregate still sits in the rollup with its failure; the
// newer run's own aggregate has not reported yet. The stale entry must not count as "the required check is there": the pull request is open,
// nothing runs, nothing failed, and it looked green and unmergeable, so its agent was sent back to merge it again and again.
test('a required check that only an older cut-off run reported is missing at the head (replay of a landing sent back again and again)', async () => {
  const at = (name, run, conclusion, started) => ({ __typename: 'CheckRun', name, workflowName: 'ci', status: 'COMPLETED', conclusion, startedAt: started, detailsUrl: `https://x/actions/runs/${run}/job/${name.length}` });
  const rollup = [at('test (20)', 100, 'SUCCESS', '2026-12-26T23:45:59Z'), at('test (26)', 100, 'CANCELLED', '2026-12-26T23:46:00Z'), at('ci', 100, 'FAILURE', '2026-12-27T00:01:29Z'),
    at('test (20)', 200, 'SUCCESS', '2026-12-27T00:18:16Z'), at('test (26)', 200, 'SUCCESS', '2026-12-27T00:18:09Z')];
  const checks = (await gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]], { requiredCheck: 'ci' }).g.pr(3)).checks;
  assert.deepEqual(checks.missing, ['ci']);
  assert.deepEqual(checks.failing, []);
});

// A TAP "not ok" with a TODO directive does not fail the suite: it is no failing test, so no fix round hunts it.
test('a not-ok test marked TODO is no failing test in a CI log', async () => {
  const { failedTestsIn } = await import('../adapters/github.mjs');
  const log = [
    'not ok 22 - the check has run on every extra case',
    'not ok 23 - the bar of the pool # TODO the search budget ran out with 24 cases done',
    'not ok 24 - lower case todo # todo later',
  ].join('\n');
  assert.deepEqual(failedTestsIn(log).map(t => t.name), ['the check has run on every extra case']);
});

test('a pull request whose failed checks are all cancelled jobs carries the time of the last cancel; one failed test hides it', async () => {
  const job = (name, conclusion, extra = {}) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, detailsUrl: 'https://x/runs/5/job/1', ...extra });
  const pr = rollup => gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]]).g.pr(3);
  const cancelled = job('test (24)', 'CANCELLED', { startedAt: '2026-12-26T10:00:00Z', completedAt: '2026-12-26T10:15:30Z' });
  assert.equal((await pr([cancelled, job('gate', 'FAILURE')])).checks.cancelledAt, Date.parse('2026-12-26T10:15:30Z'));
  // five failed test jobs, one cancelled job and a failed gate: a failure, so no rerun
  const tests = [1, 2, 3, 4, 5].map(n => job(`test (${n})`, 'FAILURE'));
  assert.equal((await pr([cancelled, ...tests, job('gate', 'FAILURE')])).checks.cancelledAt, undefined);
  assert.equal((await pr([cancelled, job('lint', 'FAILURE', { detailsUrl: 'https://x/runs/6/job/1' })])).checks.cancelledAt, undefined);
});

// A Mac job that was abandoned (its runner was lost) ends cancelled with no end time. The required check that sums the runs then fails
// with "mac: abandoned". That is no verdict on the branch: the run goes again, and no fix round hunts a test that never ran.
test('a cancelled job with no end time still marks the failed required check as a cancel to run again (abandoned Mac job)', async () => {
  const job = (name, conclusion, extra = {}) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, detailsUrl: 'https://x/runs/9/job/1', ...extra });
  const rollup = [job('linux', 'SUCCESS', { completedAt: '2026-12-27T10:10:00Z' }), job('mac', 'CANCELLED', { startedAt: '2026-12-27T10:00:00Z' }), job('ci', 'FAILURE', { completedAt: '2026-12-27T10:20:00Z' })];
  const checks = (await gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]], { requiredCheck: 'ci' }).g.pr(3)).checks;
  assert.equal(checks.cancelledAt, Date.parse('2026-12-27T10:20:00Z'));
});
