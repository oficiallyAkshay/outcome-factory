// Three drills of the GitHub pool, run together on stand-ins: a stand-in for gh and one for the pool's `lend` give the answers and
// record each call. No real credential is read and no budget is spent. A pull request is read, brought up to date and merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, rateGuard, lender } from '../adapters/github.mjs';

const READ = 'standin-read-token', MERGE = 'standin-merge-token';
const green = [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }];

// state of each credential: 'ok', 'limited' (every call answers "rate limit") or 'noaccess' (the app does not see the repository).
function drill({ login = 'ok', read = 'ok', merge = 'ok' } = {}) {
  let t = Date.parse('2026-12-23T10:00:00Z');
  const now = () => t;
  const st = { login, read, merge };
  const calls = [], notes = [];
  const who = o => (o?.env?.GH_TOKEN === READ ? 'read' : o?.env?.GH_TOKEN === MERGE ? 'merge' : 'login');
  const lease = secret => JSON.stringify({ secret, lease: `L-${secret}`, lease_ends_at: new Date(t + 3_600_000).toISOString() });
  const run = async (cmd, args, opts) => {
    const token = who(opts);
    if (cmd === 'poolshark') return lease(args[1] === 'github-reads' ? READ : MERGE);
    if (cmd === 'poolshark-report') return '';
    calls.push({ token, line: `${cmd} ${args.join(' ')}`, at: t });
    if (cmd === 'git') return args[0] === 'rev-parse' ? 'abc\n' : '';
    if (args.includes('rate_limit')) {
      const left = st[token] === 'limited' ? 0 : 5000;
      return JSON.stringify({ resources: { core: { remaining: left, reset: (t + 600_000) / 1000 }, graphql: { remaining: left, reset: (t + 600_000) / 1000 } } });
    }
    if (st[token] === 'limited') throw new Error('gh exited 1: API rate limit exceeded');
    if (st[token] === 'noaccess' && token !== 'login') throw new Error('gh exited 1: Resource not accessible by integration (mergePullRequest)');
    if (args[0] === 'api' && /^repos\/o\/r\/pulls\/\d+$/.test(args[1])) return JSON.stringify({ title: 'T', state: 'open', merged: false, mergeable: true, mergeable_state: 'clean', changed_files: 1, head: { ref: 'b', sha: 'abc', repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } } });
    if (args[0] === 'api' && /^repos\/o\/r\/pulls\/\d+\/files/.test(args[1])) return '[]';
    if (args[0] === 'api' && /check-runs/.test(args[1])) return JSON.stringify({ check_runs: [{ name: 'gate', status: 'completed', conclusion: 'success' }] });
    if (args[0] === 'api' && /\/status$/.test(args[1])) return JSON.stringify({ statuses: [] });
    if (args[0] === 'pr' && args[1] === 'view' && args.includes('mergeStateStatus')) return JSON.stringify({ mergeStateStatus: 'CLEAN' });
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ title: 'T', state: 'OPEN', headRefName: 'b', headRefOid: 'abc', baseRefName: 'main', changedFiles: 1, files: [], statusCheckRollup: green, mergeable: 'MERGEABLE' });
    if (args[0] === 'api' && /^repos\/o\/r$/.test(args[1])) return JSON.stringify({ allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false });
    return '';
  };
  const mk = group => lender({ lend: ['poolshark', 'lend', group], report: ['poolshark-report'], run, now });
  const g = github({ repo: 'o/r', run, guard: rateGuard({ now }), readToken: mk('github-reads'), mergeToken: mk('github-merges'), onNote: n => notes.push(n) });
  return { g, calls, notes, st, advance: ms => { t += ms; } };
}
const by = (calls, part) => calls.filter(c => c.line.includes(part) && !c.line.includes('rate_limit')).map(c => c.token);
const real = (calls, token) => calls.filter(c => c.token === token && !c.line.includes('rate_limit'));

test('drill 1: every call of the login answers "rate limit": reads, the update and the merge go with the apps; the one login-only step (the repository merge settings) waits and then goes on', async () => {
  const d = drill({ login: 'limited' });
  await d.g.strayOnBase('a', 'b');
  assert.ok(await d.g.pr(7));
  await d.g.updateBranch(7);
  assert.equal(await d.g.merge(7, { method: 'squash' }), 'merged');
  assert.deepEqual(by(d.calls, 'compare/a...b'), ['read']);
  assert.ok(by(d.calls, 'pulls/7').includes('read') && !by(d.calls, 'pulls/7').includes('login'));
  assert.deepEqual(by(d.calls, 'update-branch'), ['merge']);
  assert.deepEqual(by(d.calls, 'pr merge 7'), ['merge']);
  assert.deepEqual(real(d.calls, 'login').filter(c => c.line.startsWith('gh')), [], 'the login makes no gh call while limited');
  // The login-only step: with no merge method given, the repository's merge settings are read with the login. It waits.
  await assert.rejects(d.g.merge(7), e => e.rateLimited && e.retryAt > Date.parse('2026-12-23T10:00:00Z'));
  assert.deepEqual(real(d.calls, 'login').filter(c => c.line.startsWith('gh')), [], 'it waits without calling');
  d.st.login = 'ok'; d.advance(11 * 60_000);
  assert.equal(await d.g.merge(7), 'merged');
  assert.deepEqual(d.calls.filter(c => c.line === 'gh api repos/o/r').map(c => c.token), ['login'], 'the settings read is the login\'s');
});

test('drill 2: the read apps and the merge app answer "rate limit": the same work goes on with the login', async () => {
  const d = drill({ read: 'limited', merge: 'limited' });
  await d.g.strayOnBase('a', 'b');
  await d.g.pr(7);
  await d.g.updateBranch(7);
  assert.equal(await d.g.merge(7, { method: 'squash' }), 'merged');
  assert.deepEqual(by(d.calls, 'pr merge 7'), ['login']);
  assert.deepEqual(by(d.calls, 'update-branch'), ['login']);
  assert.deepEqual(by(d.calls, 'compare/a...b'), ['login']);
  assert.equal(d.notes.length, 0, 'a limit is no lack of access: the board is told nothing');
});

test('drill 3: the merge app has no access to the repository: the login merges and the board is told once', async () => {
  const d = drill({ merge: 'noaccess' });
  assert.equal(await d.g.merge(7, { method: 'squash' }), 'merged');
  await d.g.updateBranch(7);
  assert.equal(await d.g.merge(8, { method: 'squash' }), 'merged');
  assert.deepEqual(by(d.calls, 'pr merge 7'), ['merge', 'login']);
  assert.equal(d.notes.length, 1);
  assert.match(d.notes[0], /merge app has no access/);
  assert.ok(!JSON.stringify(d.notes).includes(MERGE));
});
