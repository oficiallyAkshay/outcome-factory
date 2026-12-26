import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, RateLimited, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { open } from '../src/db.mjs';
import { GH } from './fixtures/gh-errors.mjs';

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
// The head the engine pushed: a merge reads the pull request's head and the local branch tip, and pins to it.
const roots = ['rev-list --max-parents=0', 'r0\n']; // every ref has the one root: the push check of old history (src/roots.mjs) passes
const pushed = [['headRefOid', { headRefName: 'b', headRefOid: 'abc', isCrossRepository: false }], ['rev-parse --verify refs/heads/b', 'abc\n']];
const gh = (replies, opts = {}) => {
  const f = fake([plenty, ...replies, roots, ...pushed]);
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

test('the GitHub adapter reuses an open pull request for the branch', async () => {
  const { g, calls } = gh([['pulls?state=open&head=o:b', [{ number: 7, html_url: 'https://github.com/o/r/pull/7', body: 'x', head: { ref: 'b' } }]]]);
  assert.equal(await g.openPr({ branch: 'b', title: 't', body: 'x' }), 'https://github.com/o/r/pull/7');
  assert.ok(!calls.some(c => c.includes('pr create')));
});

test('the GitHub adapter opens a pull request when none is open for the branch', async () => {
  const { g, calls } = gh([['pr list', []], ['pr create', 'Creating\nhttps://github.com/o/r/pull/8\n']]);
  assert.equal(await g.openPr({ branch: 'b', title: 't', body: 'x', base: 'main' }), 'https://github.com/o/r/pull/8');
  assert.ok(calls.some(c => c.includes('pr create --head b --title t --body x --base main --repo o/r')));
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

test('the GitHub adapter merges with squash now, or arms auto-merge', async () => {
  const { g, calls } = gh([]);
  await g.merge(4);
  await g.merge(5, { auto: true });
  assert.ok(calls.includes('gh pr merge 4 --squash --match-head-commit abc --subject Pull request #4 --body  --repo o/r'));
  assert.ok(calls.includes('gh pr merge 5 --auto --squash --match-head-commit abc --subject Pull request #5 --body  --repo o/r'));
});

test('merge and armMerge on an already merged pull request answer merged and call no gh merge; a closed one is refused', async () => {
  for (const auto of [false, true]) {
    const { g, calls } = gh([['title,state', { state: 'MERGED', headRefName: 'b', headRefOid: 'zzz' }]]);
    assert.equal(await (auto ? g.armMerge(4) : g.merge(4)), 'merged');
    assert.ok(!calls.some(c => c.includes('pr merge')));
  }
  const { g } = gh([['title,state', { state: 'CLOSED', headRefName: 'b', headRefOid: 'abc' }]]);
  await assert.rejects(g.merge(4), /closed/);
});

test('the GitHub adapter merges now when the repository does not allow auto-merge and checks pass', async () => {
  const { g, calls } = gh([
    ['--auto', GH.autoOff()],
    ['--json statusCheckRollup', { statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] }],
  ]);
  assert.equal(await g.armMerge(4), 'merged');
  assert.ok(calls.includes('gh pr merge 4 --squash --match-head-commit abc --subject Pull request #4 --body  --repo o/r'));
});

test('armMerge answers each recorded gh refusal the way the merged wait expects', async () => {
  for (const [name, err, want] of [
    ['a conflict', GH.notMergeable(), 'merge-when-green'],
    ['a base that moved', GH.baseModified(), 'merge-when-green'],
    ['a refused method, then the next one', GH.squashRefused(), 'armed'],
  ]) {
    const { g } = gh([['--squash', err]]);
    assert.equal(await g.armMerge(3), want, name);
  }
});

test('a branch GitHub cannot rebase merges by squash where the repository allows it', async () => {
  const { g, calls } = gh([['--rebase', GH.noRebase()]]);
  assert.equal(await g.armMerge(3, 'rebase'), 'armed');
  assert.ok(calls.includes('gh pr merge 3 --auto --squash --match-head-commit abc --subject Pull request #3 --body  --repo o/r'), calls.join('\n'));
});

test('a branch GitHub cannot rebase, where no squash is allowed, is refused for its own ticket: never a short fault', async () => {
  const { classify } = await import('../src/error-kind.mjs');
  const flags = ['api repos/o/r', { allow_squash_merge: false, allow_rebase_merge: true, allow_merge_commit: true }];
  const own = e => e.noRebase && e.kind === 'refused' && classify(e) === 'refused' && /can't be rebased/.test(e.message);
  const arm = gh([flags, ['--rebase', GH.noRebase()]]);
  await assert.rejects(arm.g.armMerge(3), own);
  assert.ok(!arm.calls.some(c => c.includes('--squash') || c.includes('--merge ')), 'no other method: the build makes the branch one commit');
  const now = gh([flags, ['headRefOid', { mergeStateStatus: 'CLEAN', headRefName: 'b', headRefOid: 'abc' }], ['--rebase', GH.noRebase()]]);
  await assert.rejects(now.g.mergeIfReady(3), own);
  // A ruleset that refuses the squash leaves the rebase refusal standing.
  const rules = gh([['--rebase', GH.noRebase()], ['--squash', GH.squashRefused()]]);
  await assert.rejects(rules.g.armMerge(3, 'rebase'), own);
});

test('armMerge stops with the full gh text when the error is one it does not know', async () => {
  const text = 'gh exited 1: GraphQL: Something GitHub worded newly (mergePullRequest)';
  const { g } = gh([['pr merge', new Error(text)]]);
  await assert.rejects(g.armMerge(3), e => e.message === text);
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

test('the github.pr.merged wait fails when the pull request closes unmerged', async () => {
  const w = builtins({ github: fakeHub({ pr: async () => view({ state: 'closed' }) }) }).waits['github.pr.merged'];
  await assert.rejects(w(ctx()), e => /closed without merging/.test(e.message) && e.faultCause === 'pr-closed' && e.closed === true);
  const m = builtins({ github: fakeHub({ pr: async () => view({ state: 'merged' }) }) }).waits['github.pr.merged'];
  assert.equal(await m(ctx()), true);
});

test('the github.pr.merged wait brings a pull request that is behind main up to date', async () => {
  const seen = [];
  const w = builtins({ github: fakeHub({ pr: async () => view({ behind: true }), updateBranch: async n => seen.push(n) }) }).waits['github.pr.merged'];
  assert.equal(await w(ctx()), false);
  assert.deepEqual(seen, [9]);
});

test('a branch that falls behind again and again is updated each time, and past transientTries updates it is said as an alarm', async () => {
  const seen = [];
  const hub = fakeHub({ pr: async () => view({ behind: true }), updateBranch: async n => seen.push(n) });
  const w = builtins({ github: hub }, { policy: { transientTries: 2 } }).waits['github.pr.merged'];
  const c = ctx();
  assert.equal(await w(c), false);
  assert.equal(await w(c), false);
  assert.equal(c.db.alarmed('merge-stuck:T-1').count, 0, 'no alarm within the limit');
  assert.equal(await w(c), false);
  assert.deepEqual(seen, [9, 9, 9], 'the third update is made too');
  assert.match(c.db.alarms().find(a => a.key === 'merge-stuck:T-1').text, /keeps falling behind its base/);
});

// The run record of a build whose merge wait broke: its pull request fell behind its base 6 times while other pull requests
// of the repository merged first, and the wait failed with "it is not updated again". Replayed, the wait keeps the pull
// request up to date and ends once it merges: no fault, no finding and no question to the owner.
test('replay: a pull request that falls behind its base 8 times still merges, with no fault and no question', async () => {
  const states = [...Array(8).fill(view({ behind: true, checks: { failing: [], pending: ['gate'], cancelled: [] } })),
    view({ checks: { failing: [], pending: ['gate'], cancelled: [] } }), view({ state: 'merged', branch: 'of/b-cd4a8a25abc2' })];
  const seen = [];
  const hub = fakeHub({ pr: async () => states.shift(), updateBranch: async n => seen.push(n), deleteBranch: async () => {} });
  const w = builtins({ github: hub }).waits['github.pr.merged'];
  const c = ctx();
  c.db.upsertTicket({ id: 'T-1', source: 't', intent: 'open' });
  const ends = [];
  while (states.length) ends.push(await w(c));
  assert.deepEqual(ends, [...Array(9).fill(false), true]);
  assert.equal(seen.length, 8, 'every fall behind is brought up to date');
  assert.deepEqual(c.db.entries('T-1', 'finding'), [], 'no finding');
  assert.equal(c.db.openQuestion?.('T-1') ?? null, null, 'no question to the owner');
  assert.equal(c.db.alarmed('merge-stuck:T-1').count, 0, 'the merge clears the alarm');
});

test('updating a branch that is behind leaves no finding, so the last finding stays the reason of a stop', async () => {
  const hub = fakeHub({ pr: async () => view({ behind: true }), updateBranch: async () => {} });
  const w = builtins({ github: hub }).waits['github.pr.merged'];
  const c = ctx();
  c.db.upsertTicket({ id: 'T-1', source: 't', intent: 'open' });
  c.db.addEntry({ ticket: 'T-1', kind: 'finding', key: 'why', body: { error: 'the reason' } });
  await w(c);
  assert.deepEqual(c.db.entries('T-1', 'finding').map(f => f.key), ['why']);
});

test('the adapter hands the steps a pull request with no host words in it', async () => {
  const raw = { state: 'OPEN', mergeable: 'CONFLICTING', mergeStateStatus: 'BEHIND', headRefName: 'of/b-cd4a8a25abc2', headRefOid: 'abc',
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: 'https://x/runs/1' },
      { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS' }] };
  assert.deepEqual(await gh([['pr view', raw]]).g.pr(3), { state: 'open', conflicting: true, behind: true,
    checks: { failing: ['gate'], pending: ['lint'], cancelled: ['https://x/runs/1'] }, branch: 'of/b-cd4a8a25abc2', head: 'abc' });
});

test('a check of an older run that a newer run of the same workflow replaced is not counted or run again', async () => {
  const check = (conclusion, job, status = 'COMPLETED') => ({ __typename: 'CheckRun', name: 'gate', workflowName: 'gate', status, conclusion, detailsUrl: `https://x/runs/${job}` });
  const pr = rollup => gh([['pr view', { state: 'OPEN', statusCheckRollup: rollup }]]).g.pr(3);
  // Two runs on one commit: the newer one cancelled the older and still runs.
  assert.deepEqual((await pr([check('CANCELLED', '1/job/7'), check(null, '2/job/8', 'IN_PROGRESS')])).checks, { failing: [], pending: ['gate'], cancelled: [] });
  // The newer one passed, and the older one failed on a description that has changed since: the pull request is green.
  assert.deepEqual((await pr([check('FAILURE', '1/job/7'), check('SUCCESS', '2/job/8'), check('CANCELLED', '1/job/6')])).checks, { failing: [], pending: [], cancelled: [] });
  // A cancelled check of the newest run is named by its run, the same for each attempt, so its one rerun stays one.
  assert.deepEqual((await pr([check('SUCCESS', '1/job/7'), check('CANCELLED', '2/job/9')])).checks, { failing: ['gate'], pending: [], cancelled: ['https://x/runs/2'] });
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
  assert.deepEqual((await gh([['pr view', { state: 'OPEN', statusCheckRollup: alone }]]).g.pr(3)).checks, { failing: ['test 1/5', 'gate'], pending: [], cancelled: ['https://x/runs/2'] });
});

test('the github.pr.merged wait sends failed checks back for a fix once every check has finished', async () => {
  const w = (failing, pending = []) => builtins({ github: fakeHub({ pr: async () => view({ checks: { failing, pending, cancelled: [] } }) }) }).waits['github.pr.merged'](ctx());
  assert.equal(await w(['gate'], ['shard 2']), false);
  await assert.rejects(w(['gate', 'shard 4']), e => e.checksFailed && /checks failed on pull request 9: gate, shard 4/.test(e.message));
});

test('one github.pr.merged check reads the pull request once', async () => {
  const f = fake([plenty, ['compare/abc...main', { files: [] }], ['pr view', JSON.stringify({ state: 'OPEN', mergeable: 'MERGEABLE', statusCheckRollup: [], headRefOid: 'abc', baseRefName: 'main', files: [] })]]);
  const hub = github({ repo: 'o/r', run: viaPrView(f.run) });
  assert.equal(await builtins({ github: hub }).waits['github.pr.merged'](ctx()), false);
  assert.equal(f.calls.filter(c => c.includes('commits/abc/check-runs')).length, 1, 'the checks of the head are read once');
});

test('the github code steps push, merge and release with the right arguments', async () => {
  const seen = [];
  const hub = { push: async a => seen.push(['push', a]), merge: async (n, o) => seen.push(['merge', n, o]), release: async a => { seen.push(['release', a]); return 'u'; } };
  const { code } = builtins({ github: hub });
  await code['github.push'](ctx({ step: { cwd: '/w' } }));
  await code['github.pr.merge'](ctx({ step: { auto: true } }));
  await code['github.release'](ctx({ step: { tag: 'v2', notes: 'n' } }));
  assert.deepEqual(seen, [['push', { branch: 'of/b-cd4a8a25abc2', base: undefined, cwd: '/w', ticket: 'T-1' }], ['merge', 9, { auto: true, repair: false }], ['release', { tag: 'v2', title: undefined, notes: 'n', target: undefined, ticket: 'T-1' }]]);
});

test('a wait check that throws stops the job as failed', async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'w', kind: 'wait', until: 'boom' }] };
  const res = await runJob(db, { run: 'r1', runbook, ticket: { id: 'T-1' }, waits: { boom: () => { throw new Error('checks failed: gate'); } } });
  assert.equal(res.state, 'failed');
  assert.match(res.error, /checks failed: gate/);
});

test('a squash merge writes only the title and number as its commit message, so no tracker id or pull request text reaches the history', async () => {
  const { g, calls } = gh([['pr view 9 --json title', { title: 'Fix the bin link', headRefName: 'b', headRefOid: 'abc' }]]);
  await g.merge(9, { auto: true, method: 'squash' });
  const m = calls.find(c => c.includes('pr merge 9'));
  assert.ok(m.includes('--subject Fix the bin link (#9)'), m);
  assert.ok(m.includes('--body '), m);
});

test('a GitHub server error leaves at once as a transient error and the call never sleeps; any other error is fatal', async () => {
  // Live 2026-12-08: one "Something went wrong while executing your query" reply failed a whole build.
  let n = 0;
  const flaky = () => { n++; throw new Error('gh exited 1: GraphQL: Something went wrong while executing your query on 2026-12-08T06:10:03Z.'); };
  const { g } = gh([['pr list', flaky]]);
  const t0 = Date.now();
  await assert.rejects(() => g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'b' }), e => e.kind === 'transient');
  assert.equal(n, 1, 'one call, no inline retry');
  assert.ok(Date.now() - t0 < 1000, 'no inline sleep');
  const bad = gh([['pr list', new Error('gh exited 1: no such repository')]]);
  await assert.rejects(() => bad.g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'b' }), e => /no such repository/.test(e.message) && e.kind === 'fatal');
});

test('a merge is pinned to the head the engine pushed and refuses a fork or a moved head', async () => {
  const head = (over = {}) => ['pr view', { title: 't', headRefName: 'of/b-cd4a8a25abc2', headRefOid: 'abc', isCrossRepository: false, ...over }];
  const ours = ['rev-parse', 'abc\n'];
  const { g, calls } = gh([head(), ours]);
  await g.merge(4);
  assert.ok(calls.includes('gh pr merge 4 --squash --match-head-commit abc --subject t (#4) --body  --repo o/r'));
  await assert.rejects(gh([head({ isCrossRepository: true }), ours]).g.merge(4), e => e.kind === 'refused' && /fork/.test(e.message));
  await assert.rejects(gh([head({ headRefOid: 'zzz' }), ours, ['merge-base --is-ancestor', Object.assign(new Error('git exited 1'), { code: 1 })]]).g.merge(4), e => e.kind === 'refused' && /not the commit the engine pushed/.test(e.message));
});

test('the merge step refuses a pull request with zero changed files', async () => {
  const head = ['pr view', { title: 't', headRefName: 'of/b-cd4a8a25abc2', headRefOid: 'abc', isCrossRepository: false, changedFiles: 0 }];
  const { g, calls } = gh([head, ['rev-parse', 'abc\n']]);
  await assert.rejects(g.merge(4), e => e.kind === 'refused' && /changes no files/.test(e.message));
  await assert.rejects(g.armMerge(4), /changes no files/);
  assert.ok(!calls.some(c => c.startsWith('gh pr merge')), 'nothing was merged');
});

test('a build whose branch changes nothing against main pushes nothing and opens no pull request', async () => {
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
  const real = github({ cwd: repo, base: 'main' });
  const opened = [];
  const hub = { ...real, openPr: async a => { opened.push(a.branch); return 'https://github.com/o/r/pull/1'; } };
  const { code } = builtins({ github: hub });
  const db = open(':memory:');
  for (const id of ['T-1', 'T-2']) {
    const ticket = { id }, outputs = {};
    outputs.push = await code['github.push']({ ticket, outputs, step: { base: 'main', cwd: repo } });
    outputs.pr = await code['github.pr.open']({ db, run: `${id}#1`, ticket, outputs, step: {} });
    assert.equal(outputs.push, 'no-change');
    assert.equal(outputs.pr, 'no-change');
  }
  assert.deepEqual(opened, [], 'no pull request opened');
  assert.equal(g(join(d, 'remote.git'), 'branch', '--list', 'of/*').trim(), '', 'no branch pushed');
  // A branch with a real change still pushes and opens its pull request.
  g(repo, 'checkout', '-q', '-b', 'of/b-ad567e4e8cd1'); writeFileSync(join(repo, 'new.txt'), 'new\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'new');
  const outputs = {};
  outputs.push = await code['github.push']({ ticket: { id: 'T-3' }, outputs, step: { base: 'main', cwd: repo } });
  await code['github.pr.open']({ db, run: 'T-3#1', ticket: { id: 'T-3' }, outputs, step: {} });
  assert.deepEqual(opened, ['of/b-ad567e4e8cd1']);
});

test('a merged pull request has its branch deleted', async () => {
  const { g, calls } = gh([['git/refs', new Error('gh: Reference does not exist (HTTP 422)')]]);
  await g.deleteBranch('of/b-cd4a8a25abc2'); // already gone: not an error
  assert.ok(calls.includes('gh api -X DELETE repos/o/r/git/refs/heads/of/b-cd4a8a25abc2'), calls.join('\n'));
  const gone = [];
  const w = builtins({ github: fakeHub({ pr: async () => view({ state: 'merged', branch: 'of/b-cd4a8a25abc2' }), deleteBranch: async b => gone.push(b) }) }).waits['github.pr.merged'];
  assert.equal(await w(ctx()), true);
  assert.deepEqual(gone, ['of/b-cd4a8a25abc2']);
});

test('a merge reads the methods the repository allows and uses only those', async () => {
  const { g, calls } = gh([['api repos/o/r', { allow_squash_merge: false, allow_rebase_merge: true, allow_merge_commit: false }]], { base: 'main' });
  assert.equal(await g.armMerge(3), 'armed');
  await g.merge(4);
  const merges = calls.filter(c => c.includes('pr merge'));
  assert.deepEqual(merges, ['gh pr merge 3 --auto --rebase --match-head-commit abc --repo o/r', 'gh pr merge 4 --rebase --match-head-commit abc --repo o/r']);
  assert.equal(calls.filter(c => c === 'gh api repos/o/r').length, 1, 'read once');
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

test('a merge is held while the required check is red on main', async () => {
  const head = ['pr view', { title: 't', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false }];
  const main = conclusion => ['commits/m1/check-runs', { check_runs: [{ id: 2, status: 'COMPLETED', conclusion }, { id: 1, status: 'completed', conclusion: 'success' }] }];
  const passed = ['pr view', { ...head[1], statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] }];
  const waiting = gh([head, ['commits?sha=main', [{ sha: 'm1' }]], main('failure')], { requiredCheck: 'gate' });
  await assert.rejects(waiting.g.merge(3), e => e.notGreen && !e.mainRed);
  assert.ok(!waiting.calls.some(c => c.includes('commits?sha=main') || c.includes('commits/m1')), 'a pull request that waits for its own checks never reads main');
  const red = gh([passed, ['commits?sha=main', [{ sha: 'm1' }]], main('failure')], { requiredCheck: 'gate' });
  assert.equal(await red.g.armMerge(3), 'merge-when-green');
  await assert.rejects(red.g.merge(3), e => e.mainRed && e.kind === 'transient' && /gate is red on main/.test(e.message));
  assert.ok(!red.calls.some(c => c.includes('pr merge')), 'nothing merged or armed');
  assert.ok(red.calls.includes('gh api repos/o/r/commits/m1/check-runs?check_name=gate&per_page=100'));
  const green = gh([passed, ['commits?sha=main', [{ sha: 'm1' }]], main('success')], { requiredCheck: 'gate' });
  assert.equal(await green.g.armMerge(3), 'armed');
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
  const wait = checks => builtins({ github: fakeHub({ pr: async () => view({ checks: { cancelled: [], ...checks } }), ciUsage: usage }) }).waits['github.pr.merged'](ctx({ db, run: 'T-1#1' }));
  assert.equal(await wait({ failing: [], pending: ['ci'] }), false);
  assert.equal(db.run('T-1#1').ci_minutes, null, 'nothing is read while checks run');
  assert.equal(await wait({ failing: [], pending: [] }), false);
  await wait({ failing: [], pending: [] });
  assert.equal(db.run('T-1#1').ci_minutes, 4, 'the same head is counted once');
  assert.equal(db.run('T-1#1').ci_cost, 0.032);
});

test('a second run on the same head counts its own CI minutes', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build' });
  const hub = fakeHub({ pr: async () => view({ head: 'abc' }), ciUsage: async () => ({ head: 'abc', minutes: 4, cost: 0.032 }) });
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

test('a merge waits until every check of the head has reported and passed, from the moment before any check registers', async () => {
  // Replays a pull request right after its push, on a repository with no branch protection: GitHub merges at once on
  // any `gh pr merge`, so the engine must hold it. The head holds a workflow that runs on pull requests.
  const gate = (status, conclusion = '') => ({ __typename: 'CheckRun', name: 'gate', status, conclusion });
  const at = (rollup, opts) => gh([
    // no branch protection: the host calls it ready
    ['headRefOid', { title: 't', state: 'OPEN', mergeStateStatus: 'CLEAN', headRefName: 'b', headRefOid: 'abc', isCrossRepository: false, statusCheckRollup: rollup }],
    ['ls-tree -r --name-only abc -- .github/workflows', '.github/workflows/gate.yml\n'],
    ['show abc:.github/workflows/gate.yml', 'on:\n  pull_request:\njobs: {}\n'],
  ], opts);
  for (const [name, rollup, opts] of [
    ['no check registered yet', []],
    ['gate queued', [gate('QUEUED')]],
    ['gate running', [gate('IN_PROGRESS')]],
    ['gate failed', [gate('COMPLETED', 'FAILURE')]],
    ['the required check not registered, another passed', [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }], { requiredCheck: 'gate' }],
    ['the required check passed, another still runs', [gate('COMPLETED', 'SUCCESS'), { __typename: 'StatusContext', context: 'ci/x', state: 'PENDING' }], { requiredCheck: 'gate' }],
  ]) {
    const { g, calls } = at(rollup, opts);
    assert.equal(await g.armMerge(3), 'merge-when-green', name);
    await assert.rejects(g.merge(3), e => e.notGreen && e.kind === 'transient', name);
    assert.match(await g.mergeIfReady(3), /the checks of abc/, name);
    assert.ok(!calls.some(c => c.includes('pr merge')), `${name}: nothing merged or armed`);
  }
  const green = at([gate('COMPLETED', 'SUCCESS')]);
  assert.equal(await green.g.armMerge(3), 'armed');
  assert.ok(green.calls.some(c => c.startsWith('gh pr merge 3 --auto')));
  // Auto-merge refused while the head read green, and a check registered before the direct merge: still held.
  let reads = 0;
  const late = gh([['--auto', GH.autoOff()], 
    ['headRefOid', () => JSON.stringify({ title: 't', state: 'OPEN', headRefName: 'b', headRefOid: 'abc', isCrossRepository: false, statusCheckRollup: [gate('COMPLETED', 'SUCCESS'), ...(reads++ ? [{ __typename: 'CheckRun', name: 'late', status: 'QUEUED' }] : [])] })]]);
  assert.equal(await late.g.armMerge(3), 'merge-when-green');
  assert.ok(!late.calls.some(c => c.startsWith('gh pr merge 3 --squash')), 'no direct merge');
  // A repository with no workflow that runs on a pull request has no check to wait for.
  const none = gh([['headRefOid', { title: 't', state: 'OPEN', headRefName: 'b', headRefOid: 'abc', isCrossRepository: false, statusCheckRollup: [] }],
    ['ls-tree -r --name-only abc -- .github/workflows', '.github/workflows/release.yml\n'], ['show abc:', 'on:\n  push:\n    branches: [main]\n']]);
  assert.equal(await none.g.armMerge(3), 'armed');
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

test('a rerun of a check that already runs is a rerun that worked: the call and the step do not fail', async () => {
  const red = run => ({ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://github.com/o/r/actions/runs/${run}/job/9${run}` });
  const busy = new Error('gh exited 1: failed to rerun: HTTP 403: This workflow is already running (https://api.github.com/repos/o/r/actions/runs/5/rerun-failed-jobs)');
  const { g } = gh([['pr view', { statusCheckRollup: [red(5)] }], ['run rerun', busy]]);
  await g.rerunFailed(3);
  await g.rerun('https://github.com/o/r/actions/runs/5/job/95');
  // Any other refusal still fails.
  const other = gh([['run rerun', new Error('gh exited 1: HTTP 404: Not Found')]]);
  await assert.rejects(other.g.rerun('https://github.com/o/r/actions/runs/5/job/95'), /Not Found/);
  // The wait of a pull request whose cancelled check already runs again waits for the checks, and does not fail.
  const hub = fakeHub({ pr: async () => view({ checks: { failing: [], pending: [], cancelled: ['https://github.com/o/r/actions/runs/5/job/95'] } }), rerun: g.rerun });
  assert.equal(await builtins({ github: hub }).waits['github.pr.merged'](ctx()), false);
});

test('archived reads whether GitHub keeps the repository read only', async () => {
  assert.equal(await gh([['api repos/o/r', { archived: true }]]).g.archived(), true);
  assert.equal(await gh([['api repos/o/r', { archived: false }]]).g.archived(), false);
  assert.equal(await github({ run: fake([]).run }).archived(), false, 'no repository: nothing to hold');
});

test('a check cancelled again after its rerun is run again, up to three times, before it counts as failed (replay of a run that ended in a checks-failed fault)', async () => {
  // Live shape (a pull request's rollup, 2026-12-23): the test jobs and the gate of one run, cancelled together twice with no newer run.
  const url = 'https://github.com/o/r/actions/runs/5/job/95';
  const reruns = [], c = ctx();
  const hub = fakeHub({ rerun: async u => reruns.push(u), pr: async () => view({ head: 'h', checks: { failing: ['test (ubuntu-latest, 22, 1/3)', 'gate'], pending: [], cancelled: [url] } }) });
  const wait = () => builtins({ github: hub }).waits['github.pr.merged'](c);
  for (let i = 0; i < 3; i++) assert.equal(await wait(), false, `look ${i + 1} reruns the cancelled run`);
  assert.equal(reruns.length, 3);
  await assert.rejects(wait(), e => e.checksFailed, 'a run cancelled past its reruns is a failed check');
  assert.equal(reruns.length, 3);
});

test('the GitHub adapter reads a branch\'s tip and every pull request that had it as head', async () => {
  const { g } = gh([['git/ref/heads/of/b-cd4a8a25abc2', { object: { sha: 'a1' } }], ['pr list --head of/b-cd4a8a25abc2 --state all', [{ number: 1, state: 'MERGED', headRefOid: 'a1' }]]]);
  assert.deepEqual(await g.branchFacts('of/b-cd4a8a25abc2'), { tip: 'a1', prs: [{ number: 1, state: 'MERGED', head: 'a1' }] });
});

test('a branch squash merged and then re-run opens no pull request when its merged files read the same as the base', async () => {
  const { NO_CHANGE } = await import('../adapters/github.mjs');
  for (const [diffFails, opens] of [[false, false], [true, true]]) {
    const { g, calls } = gh([
      ['--state merged', [{ files: [{ path: 'src/a.mjs' }] }]],
      ['pr list', []],
      ['git diff --quiet', () => { if (diffFails) throw Object.assign(new Error('git exited 1'), { code: 1 }); return ''; }],
      ['pr create', 'https://github.com/o/r/pull/9\n'],
    ], { base: 'main' });
    const got = await g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'x' });
    assert.equal(got, opens ? 'https://github.com/o/r/pull/9' : NO_CHANGE);
    assert.equal(calls.some(c => c.includes('pr create')), opens);
    assert.ok(calls.some(c => c.includes('git diff --quiet refs/remotes/origin/main refs/remotes/origin/of/b-cd4a8a25abc2 -- :(literal)src/a.mjs')));
  }
});

// Live 2026-12-24: a branch pushed from another machine, one commit past an earlier merged pull request of the same branch, ended as
// "no change". The local ref still held the old merged state, so the compare read equal.
test('a pushed branch that differs from main opens a pull request though an earlier one merged and the local ref reads equal', async () => {
  const { NO_CHANGE } = await import('../adapters/github.mjs');
  const merged = [{ files: [{ path: 'src/a.mjs' }], headRefOid: 'old1' }];
  const setup = (remoteDiffers, extra = []) => gh([
    ...extra,
    ['--state merged', merged],
    ['pr list', []],
    ['diff --name-only old1...refs/remotes/origin/of/b-cd4a8a25abc2', 'src/b.mjs\n'],
    ['git diff --quiet', line => { if (remoteDiffers && line.includes('refs/remotes/origin/of/b-cd4a8a25abc2')) throw Object.assign(new Error('git exited 1'), { code: 1 }); return ''; }],
    ['pr create', 'https://github.com/o/r/pull/9\n'],
  ], { base: 'main' });
  const differs = setup(true);
  assert.equal(await differs.g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'x' }), 'https://github.com/o/r/pull/9');
  assert.ok(differs.calls.some(c => c.includes('git fetch --quiet origin +refs/heads/of/b-cd4a8a25abc2:refs/remotes/origin/of/b-cd4a8a25abc2')));
  assert.ok(differs.calls.some(c => c.includes('-- :(literal)src/a.mjs :(literal)src/b.mjs')), 'the files after the merged head are compared too');
  const equal = setup(false);
  assert.equal(await equal.g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'x' }), NO_CHANGE);
  assert.ok(!equal.calls.some(c => c.includes('pr create')));
});

// A branch that copies thousands of files overflowed the command line (E2BIG), the fault was transient, and the pull request never opened.
test('a pushed branch of 20000 long paths is compared in batches that each fit a command line, and the first difference ends it', async () => {
  const paths = Array.from({ length: 20000 }, (_, i) => `src/${'d'.repeat(120)}/file-${i}.mjs`);
  const setup = lastDiffers => {
    const calls = [];
    const run = async (cmd, args) => {
      calls.push([cmd, ...args]);
      const line = [cmd, ...args].join(' ');
      if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
      if (line.includes('--state merged')) return JSON.stringify([{ files: paths.map(path => ({ path })), headRefOid: 'old1' }]);
      if (args[0] === 'diff' && args[1] === '--quiet') {
        if (args.join(' ').length > 100_000) throw Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' });
        if (lastDiffers && args.includes(`:(literal)${paths.at(-1)}`)) throw Object.assign(new Error('git exited 1'), { code: 1 });
        return '';
      }
      if (line.includes('pr create')) return 'https://github.com/o/r/pull/9\n';
      return '';
    };
    return { g: github({ repo: 'o/r', run, base: 'main' }), calls };
  };
  const { NO_CHANGE } = await import('../adapters/github.mjs');
  const equal = setup(false);
  assert.equal(await equal.g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'x' }), NO_CHANGE);
  const diffs = equal.calls.filter(c => c[1] === 'diff' && c[2] === '--quiet');
  assert.ok(diffs.length > 1);
  assert.equal(diffs.reduce((n, c) => n + c.slice(c.indexOf('--') + 1).length, 0), 20000, 'every path is compared once');
  const last = setup(true);
  assert.equal(await last.g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'x' }), 'https://github.com/o/r/pull/9');
  assert.equal(last.calls.filter(c => c[1] === 'diff' && c[2] === '--quiet').length, diffs.length, 'the difference is in the last batch');
});

test('a path with a glob character is compared as a literal name', async () => {
  const { g, calls } = gh([['--state merged', [{ files: [{ path: 'src/*.mjs' }] }]], ['pr list', []]], { base: 'main' });
  await g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'x' });
  assert.ok(calls.some(c => c.endsWith('-- :(literal)src/*.mjs')));
});

test('a branch compare that cannot be read tries again and never ends as no change', async () => {
  const unreadable = gh([['--state merged', [{ files: [{ path: 'src/a.mjs' }], headRefOid: 'old1' }]], ['pr list', []], ['git fetch --quiet origin +refs/heads/of/b-cd4a8a25abc2', new Error('git exited 128: network')]], { base: 'main' });
  await assert.rejects(unreadable.g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'x' }), e => e.kind === 'transient');
  const nope = gh([['--state open', []], ['pr create', new Error('gh exited 1: No commits between main and of/b-cd4a8a25abc2')], ['--state merged', [{ number: 4, files: [] }]], ['git fetch --quiet origin +refs/heads/of/b-cd4a8a25abc2', Object.assign(new Error('git exited 128'), { code: 128 })]], { base: 'main' });
  await assert.rejects(nope.g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'x' }), e => e.kind === 'transient');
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
  const started = builtins({ github: budgetHub(log) });
  const running = fakeHub({ pr: async () => view({ checks: { failing: [], pending: ['gate'], cancelled: [] } }), rerunFailed: async n => log.push(`again ${n}`) });
  const c = budgetCtx(db, 'T-2');
  assert.equal(await builtins({ github: running }).waits['github.pr.merged'](c), false);
  assert.equal(log.length, 3, 'the two others run again');
  assert.equal(db.alarms().filter(a => a.key === 'budget:actions').length, 0, 'the alarm is cleared');
  assert.ok(started);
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

test('a merge waits for every workflow run of the head, counts a red check that is not required, and gives up on a missing run after 3 minutes', async () => {
  const check = (name, conclusion) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion });
  const wf = [['ls-tree -r --name-only abc -- .github/workflows', '.github/workflows/test.yml\n'], ['show abc:.github/workflows/test.yml', 'on:\n  pull_request:\njobs: {}\n']];
  const run = (status, conclusion = null, path = '.github/workflows/test.yml') => ({ workflow_runs: [{ id: 1, path, status, conclusion }] });
  const at = (rollup, runs, extra = [], opts) => gh([
    ['headRefOid', { title: 't', state: 'OPEN', headRefName: 'b', headRefOid: 'abc', isCrossRepository: false, statusCheckRollup: rollup }],
    ['actions/runs?head_sha=abc', runs], ...wf, ...extra], { repo: 'o/gives-up', ...opts });
  const real = Date.now;
  try {
    let now = 1e12; Date.now = () => now;
    // One fast check passed, the workflow's check has not reported: the merge waits, then goes when it passes, and is refused when it fails.
    const early = at([check('lint', 'SUCCESS')], { workflow_runs: [] }, [], { requiredCheck: 'test' });
    await assert.rejects(early.g.merge(3, { method: 'squash' }), e => e.notGreen && /have not reported/.test(e.message));
    // The alarm text names the required check that never reported, so the owner sees which workflow to look at.
    await assert.rejects(at([check('lint', 'SUCCESS')], { workflow_runs: [] }, [], { requiredCheck: 'test' }).g.merge(3, { method: 'squash' }), e => /have not reported yet \(required: test\)/.test(e.message));
    const noRequired = at([check('lint', 'SUCCESS')], { workflow_runs: [] });
    await assert.rejects(noRequired.g.merge(3, { method: 'squash' }), e => e.notGreen && /have not reported/.test(e.message));
    await assert.rejects(at([check('lint', 'SUCCESS')], run('in_progress')).g.merge(3, { method: 'squash' }), e => e.notGreen && /still run/.test(e.message));
    const ok = at([check('lint', 'SUCCESS'), check('test', 'SUCCESS')], run('completed', 'success'));
    assert.equal(await ok.g.merge(3, { method: 'squash' }), 'merged');
    await assert.rejects(at([check('lint', 'SUCCESS'), check('test', 'FAILURE')], run('completed', 'failure')).g.merge(3, { method: 'squash' }), e => e.notGreen);
    await assert.rejects(at([check('lint', 'SUCCESS')], run('completed', 'failure')).g.merge(3, { method: 'squash' }), e => e.notGreen && /failing/.test(e.message));
    // A skipped or neutral check is a pass.
    assert.equal(await at([check('a', 'SKIPPED'), check('b', 'NEUTRAL')], run('completed', 'success')).g.merge(3, { method: 'squash' }), 'merged');
    // A red check that is not named as required holds the merge.
    await assert.rejects(at([check('gate', 'SUCCESS'), check('lint', 'FAILURE')], run('completed', 'success'), [], { requiredCheck: 'gate' }).g.merge(3, { method: 'squash' }), e => e.notGreen && /fail/.test(e.message));
    // A workflow its path filter leaves out starts no run: it holds the merge for 3 minutes at most.
    const filtered = at([check('lint', 'SUCCESS')], { workflow_runs: [] });
    await assert.rejects(filtered.g.merge(3, { method: 'squash' }), e => e.notGreen);
    now += 3 * 60_000 + 1;
    assert.equal(await filtered.g.merge(3, { method: 'squash' }), 'merged');
  } finally { Date.now = real; }
});

test('a merge refused for a red check that is not required names it, and a cancelled one is not named (OSS-5099)', async () => {
  const check = (name, conclusion) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion });
  const wf = [['ls-tree -r --name-only abc -- .github/workflows', '.github/workflows/test.yml\n'], ['show abc:.github/workflows/test.yml', 'on:\n  pull_request:\njobs: {}\n']];
  const at = rollup => gh([['headRefOid', { title: 't', state: 'OPEN', headRefName: 'b', headRefOid: 'abc', isCrossRepository: false, statusCheckRollup: rollup }],
    ['actions/runs?head_sha=abc', { workflow_runs: [{ id: 1, path: '.github/workflows/test.yml', status: 'completed', conclusion: 'success' }] }], ...wf], { repo: 'o/non-required-red', requiredCheck: 'gate' }).g;
  await assert.rejects(at([check('gate', 'SUCCESS'), check('lint', 'FAILURE')]).merge(3, { method: 'squash' }), e => e.notGreen && e.failing?.join() === 'lint' && e.head === 'abc');
  await assert.rejects(at([check('gate', 'SUCCESS'), check('lint', 'CANCELLED')]).merge(3, { method: 'squash' }), e => e.notGreen && !e.failing);
});

test('a workflow its path filter leaves out stops holding the merge 3 minutes after the head was first seen, though each look builds a new adapter', async () => {
  const wf = [['ls-tree -r --name-only abc -- .github/workflows', '.github/workflows/audit.yml\n'], ['show abc:.github/workflows/audit.yml', 'on:\n  pull_request:\n    paths: [x]\njobs: {}\n']];
  const look = () => gh([
    ['headRefOid', { title: 't', state: 'OPEN', headRefName: 'b', headRefOid: 'abc', isCrossRepository: false, statusCheckRollup: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }] }],
    ['actions/runs?head_sha=abc', { workflow_runs: [] }], ...wf], { repo: 'o/new-each-look' }).g;
  const real = Date.now;
  try {
    let now = 2e12; Date.now = () => now;
    await assert.rejects(look().merge(3, { method: 'squash' }), e => e.notGreen && /have not reported/.test(e.message));
    now += 3 * 60_000 + 1;
    assert.equal(await look().merge(3, { method: 'squash' }), 'merged');
  } finally { Date.now = real; }
});

test('a workflow its path filter leaves out holds no merge once the head own first run is 3 minutes old, on the first look of a restarted engine', async () => {
  const wf = [['ls-tree -r --name-only abc -- .github/workflows', '.github/workflows/audit.yml\n.github/workflows/ci.yml\n'], ['show abc:.github/workflows/audit.yml', 'on:\n  pull_request:\n    paths: [x]\njobs: {}\n'], ['show abc:.github/workflows/ci.yml', 'on:\n  pull_request:\njobs: {}\n']];
  const look = (repo, created) => gh([
    ['headRefOid', { title: 't', state: 'OPEN', headRefName: 'b', headRefOid: 'abc', isCrossRepository: false, statusCheckRollup: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }] }],
    ['actions/runs?head_sha=abc', { workflow_runs: [{ id: 1, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', created_at: new Date(created).toISOString() }] }], ...wf], { repo }).g;
  const real = Date.now;
  try {
    const now = 3e12; Date.now = () => now;
    // The head's run started 10 minutes ago: this process has never seen the head, and the merge is not held.
    assert.equal(await look('o/restarted', now - 10 * 60_000).merge(3, { method: 'squash' }), 'merged');
    // The head's run started a minute ago: the filtered workflow may still start, so the merge waits.
    await assert.rejects(look('o/fresh', now - 60_000).merge(3, { method: 'squash' }), e => e.notGreen && /have not reported/.test(e.message));
  } finally { Date.now = real; }
});

test('with no required check named, a red test on the base branch holds every merge but the repair', async () => {
  const wf = [['ls-tree -r --name-only abc -- .github/workflows', '.github/workflows/release.yml\n'], ['show abc:', 'on:\n  push:\n']];
  const at = () => gh([
    ['headRefOid', { title: 't', state: 'OPEN', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, statusCheckRollup: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }] }],
    ['/commits/main/check-runs', { check_runs: [{ id: 9, name: 'test (ubuntu)', status: 'completed', conclusion: 'failure' }] }], ...wf]);
  await assert.rejects(at().g.merge(3, { method: 'squash' }), e => e.mainRed && /red on main/.test(e.message));
  assert.equal(await at().g.merge(3, { method: 'squash', repair: true }), 'merged');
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

// A red main merges nothing: a pull request that waits for main gets no update push (each one starts a macOS job), and the repair does.
test('with main red, a waiting pull request that is behind gets no update push, and the repair gets one', async () => {
  const seen = [];
  const hub = fakeHub({ slug: 'o/r', pr: async () => view({ behind: true }), updateBranch: async n => seen.push(n) });
  const w = builtins({ github: hub }).waits['github.pr.merged'];
  const c = ctx();
  c.db.kv('mainred:o/r', JSON.stringify({ red: true, since: 1000 }));
  assert.equal(await w(c), false);
  assert.deepEqual(seen, [], 'no update while main is red');
  assert.match(c.said?.why ?? '', /main is red/);
  const repair = ctx({ ticket: { id: 'T-2', title: 'Repair', roles: ['main-repair'] } });
  repair.db.kv('mainred:o/r', JSON.stringify({ red: true, since: 1000 }));
  assert.equal(await w(repair), false);
  assert.deepEqual(seen, [9], 'the repair is brought up to date');
  const green = ctx();
  assert.equal(await w(green), false);
  assert.deepEqual(seen, [9, 9], 'main not red: updated as before');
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
  assert.deepEqual(running.pending, ['gate']);
  assert.deepEqual(running.running, ['test (ubuntu-latest, 24, 1/5)']);
  const none = (await pr([job('scope', 'COMPLETED', 'SUCCESS')])).checks;
  assert.deepEqual(none.missing, ['gate']);
  assert.deepEqual(none.pending, []);
});

// A head with no workflow run at all has nothing to wake its checks: the pull request is closed and opened again, once the host
// holds no run for the head; a head with a run is left alone.
test('startChecks closes and reopens a pull request whose head has no workflow run, and leaves one with a run', async () => {
  const view = [['pr view', { state: 'OPEN', headRefOid: 'abc' }]];
  const none = gh([...view, ['actions/runs?head_sha=abc', { workflow_runs: [] }]]);
  assert.equal(await none.g.startChecks(3), true);
  const at = c => none.calls.findIndex(x => x.startsWith(c));
  assert.ok(at('gh pr close 3') > -1 && at('gh pr reopen 3') > at('gh pr close 3'));
  const some = gh([...view, ['actions/runs?head_sha=abc', { workflow_runs: [{ id: 1, name: 'ci', path: '.github/workflows/ci.yml' }] }]]);
  assert.equal(await some.g.startChecks(3), false);
  assert.ok(!some.calls.some(c => c.startsWith('gh pr close')));
});

test('a pull request closed unmerged is opened again once; a second close is the fault pr-closed', async () => {
  const reopened = [];
  let state = 'closed';
  const hub = fakeHub({ pr: async () => view({ state }), reopenPr: async n => { reopened.push(n); } });
  const w = builtins({ github: hub }).waits['github.pr.merged'];
  const c = ctx();
  assert.equal(await w(c), false);
  assert.deepEqual(reopened, [9]);
  await assert.rejects(w(c), e => e.faultCause === 'pr-closed' && /closed without merging/.test(e.message));
  assert.deepEqual(reopened, [9], 'only once');
  state = 'merged';
  assert.equal(await w(c), true);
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

test('a runner that prints "FAIL line N: words" names each failed test by its words, not by "line"', async () => {
  const { failedTestsIn } = await import('../adapters/github.mjs');
  const log = ['mac\tt\t== core-tests', 'mac\tt\tFAIL line 1236: engine_crash is sent', 'mac\tt\tFAIL line 1237: engine_crash says its kind: got nil, want Optional("engine_crash")', 'mac\tt\t7602 passed, 16 failed'].join('\n');
  const names = failedTestsIn(log).map(t => t.name);
  assert.deepEqual(names, ['engine_crash is sent (line 1236)', 'engine_crash says its kind: got nil, want Optional("engine_crash") (line 1237)']);
});
