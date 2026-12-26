// The merge token: a merge, an armed or disarmed auto-merge and a branch update go with the token a pool lends; the login opens,
// pushes and comments. A stand-in GitHub answers by the token it is called with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, lender, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);

const SECRET = 'ghs_merge_secret_value';
const lease = () => JSON.stringify({ secret: SECRET, lease: 'M1', lease_ends_at: new Date(Date.now() + 3_600_000).toISOString() });
const green = [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }];

// mergeAnswer(args): what the stand-in says to `gh pr merge` made with the merge token; login budgets are { core, graphql }.
function world({ lend = true, mergeAnswer, files = [], rollup = green, login = {}, head = 'abc' } = {}) {
  const calls = [], envs = [];
  const standIn = async (cmd, args, opts) => {
    const token = opts?.env?.GH_TOKEN === SECRET ? 'merge' : 'login';
    calls.push({ token, line: `${cmd} ${args.join(' ')}` });
    envs.push({ cmd, args, env: opts?.env });
    if (cmd === 'pool') return args[0] === 'lend' ? (lend ? lease() : (() => { throw new Error('no app can lend'); })()) : '';
    if (cmd === 'git') return args[0] === 'rev-parse' || args[0] === 'rev-list' ? 'abc\n' : '';
    if (token === 'login' && args.includes(login.spent ?? 'nothing')) throw new Error('gh exited 1: API rate limit exceeded');
    if (login.all && token === 'login' && cmd === 'gh') throw new Error('gh exited 1: API rate limit exceeded');
    if (args[0] === 'pr' && args[1] === 'merge' && token === 'merge' && mergeAnswer) return mergeAnswer(args);
    if (args[0] === 'pr' && args[1] === 'view' && args.some(a => a === 'files')) return JSON.stringify({ files });
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ title: 'T', state: 'OPEN', headRefName: 'b', headRefOid: head, baseRefName: 'main', changedFiles: 1, files, statusCheckRollup: rollup, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
    if (args[0] === 'api' && /^repos\/o\/r$/.test(args[1])) return JSON.stringify({ allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false });
    return '';
  };
  const run = viaPrView(standIn);
  const mergeToken = lender({ lend: ['pool', 'lend', 'github-merges'], report: ['pool', 'report'], run });
  return { calls, envs, run, g: github({ repo: 'o/r', run, mergeToken: lend === null ? undefined : mergeToken }) };
}
const by = (calls, part) => calls.filter(c => c.line.includes(part)).map(c => c.token);

test('merge, arm, disarm and branch update use the merge token; create, push, comment and close use the login', async () => {
  const { g, calls } = world();
  await g.merge(7, { method: 'squash' });
  await g.armMerge(7, 'squash');
  await g.disarmMerge(7);
  await g.updateBranch(7);
  await g.openPr({ branch: 'b', title: 'T', body: 'B', base: 'main' });
  await g.push({ branch: 'b', commit: 'abc' });
  await g.status({ commit: 'abc', context: 'screen' });
  await g.closePr(7, 'c');
  assert.deepEqual(by(calls, 'pr merge 7 --squash'), ['merge']);
  assert.deepEqual(by(calls, 'pr merge 7 --auto'), ['merge']);
  assert.deepEqual(by(calls, '--disable-auto'), ['merge']);
  assert.deepEqual(by(calls, '/pulls/7/update-branch'), ['merge']);
  assert.deepEqual(by(calls, 'pr create'), ['login']);
  assert.deepEqual(by(calls, 'git push'), ['login']);
  assert.deepEqual(by(calls, 'statuses/abc'), ['login']);
  assert.deepEqual(by(calls, 'pr close'), ['login']);
  assert.ok(by(calls, 'pr merge 7 --squash').length && calls.filter(c => c.token === 'merge' && /^gh pr (view|create|close)/.test(c.line)).length === 0, 'no read or write but the four goes with the token');
});

test('every merge check stays: the head is matched', async () => {
  const { g, calls } = world();
  await g.merge(7, { method: 'squash' });
  assert.match(calls.find(c => c.token === 'merge' && c.line.includes('pr merge')).line, /--match-head-commit abc/);
});

test('with no merge token the login merges', async () => {
  const { g, calls } = world({ lend: null });
  assert.equal(await g.merge(7, { method: 'squash' }), 'merged');
  assert.deepEqual(by(calls, 'pr merge 7'), ['login']);
});

test('a pool that lends nothing leaves the merge with the login, once', async () => {
  const { g, calls } = world({ lend: false });
  assert.equal(await g.merge(7, { method: 'squash' }), 'merged');
  assert.deepEqual(by(calls, 'pr merge 7'), ['login']);
});

test('a token refused for access, or with a spent budget, goes on with the login once', async () => {
  for (const msg of ['gh exited 1: Resource not accessible by integration (mergePullRequest)', 'gh exited 1: gh: Not Found (HTTP 404)', 'gh exited 1: API rate limit exceeded for installation']) {
    const { g, calls } = world({ mergeAnswer: () => { throw new Error(msg); } });
    assert.equal(await g.merge(7, { method: 'squash' }), 'merged', msg);
    assert.deepEqual(by(calls, 'pr merge 7'), ['merge', 'login'], msg);
  }
});

test('a pull request that changes a workflow file is merged with the login, with no try of the token', async () => {
  const { g, calls } = world({ files: [{ path: '.github/workflows/ci.yml' }] });
  await g.merge(7, { method: 'squash' });
  assert.deepEqual(by(calls, 'pr merge 7'), ['login']);
  await g.updateBranch(7);
  assert.deepEqual(by(calls, '/pulls/7/update-branch'), ['login']);
});

test('red checks, a moved head and a conflict are the answer and the login never tries again', async () => {
  for (const msg of ['gh exited 1: Required status check "gate" is failing (mergePullRequest)', 'gh exited 1: Head branch was modified. Review and try the merge again. (mergePullRequest)', 'gh exited 1: Pull request is not mergeable (mergePullRequest)', 'gh exited 1: Merge conflict (enablePullRequestAutoMerge)']) {
    const { g, calls } = world({ mergeAnswer: () => { throw new Error(msg); } });
    await assert.rejects(g.merge(7, { method: 'squash' }), e => e.kind === 'refused', msg);
    assert.deepEqual(by(calls, 'pr merge 7'), ['merge'], msg);
  }
});

test('a merge the app may not make and the login\'s GraphQL budget cannot is made over REST with the login', async () => {
  const { g, calls } = world({ login: { spent: 'merge' }, mergeAnswer: () => { throw new Error('gh exited 1: Resource not accessible by integration'); } });
  assert.equal(await g.merge(7, { method: 'squash' }), 'merged');
  assert.deepEqual(by(calls, 'pr merge 7'), ['merge', 'login']);
  assert.deepEqual(by(calls, '-X PUT repos/o/r/pulls/7/merge'), ['login']);
});

test('with every call of the login refused for a spent limit, a disarm still goes with the merge token', async () => {
  const { g, calls } = world({ login: { all: true } });
  await assert.rejects(g.pr(7), e => e.retryAt > 0 && e.github); // the login cannot even read: it is spent
  await g.disarmMerge(7);
  assert.deepEqual(by(calls, '--disable-auto'), ['merge']);
});

test('the token is in no log line, no error, no result and no environment but its own call', async () => {
  const { g, calls, envs } = world({ mergeAnswer: () => { throw new Error(`gh exited 1: bad credentials ${SECRET}`); } });
  const out = [await g.merge(7, { method: 'squash' }), await g.armMerge(7, 'squash'), await g.pr(7)];
  assert.ok(!JSON.stringify(out).includes(SECRET));
  assert.ok(!calls.some(c => c.line.includes(SECRET)), 'no command line holds it');
  for (const e of envs) if (e.env?.GH_TOKEN === SECRET) assert.ok(e.cmd === 'gh' && e.args[0] === 'pr' && ['merge', 'update-branch'].includes(e.args[1]), `only a merge call carries it: ${e.args.join(' ')}`);
  const g2 = world({ mergeAnswer: () => { throw new Error(`gh exited 1: Pull request is not mergeable (mergePullRequest) ${SECRET}`); } });
  await assert.rejects(g2.g.merge(7, { method: 'squash' }), e => { assert.ok(!String(e.message).includes(SECRET)); return true; });
});

test('a merge refused because the pull request is still a draft marks it ready and asks once more', async () => {
  let asked = 0;
  const { g, calls } = world({ mergeAnswer: () => { if (!asked++) throw new Error('gh exited 1: GraphQL: Pull Request is still a draft (mergePullRequest)'); return ''; } });
  assert.equal(await g.merge(7, { method: 'squash' }), 'merged');
  assert.equal(calls.filter(c => c.line.startsWith('gh pr ready 7')).length, 1);
  assert.equal(asked, 2);
});

test('a pull request that stays a draft after it was marked ready refuses the merge with its own error', async () => {
  const { g } = world({ mergeAnswer: () => { throw new Error('gh exited 1: GraphQL: Pull Request is still a draft (mergePullRequest)'); } });
  await assert.rejects(g.merge(7, { method: 'squash' }), e => /still a draft/.test(e.message) && e.kind === 'refused');
});
