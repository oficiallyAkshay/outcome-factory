// The adapter on a stand-in kernel: what merge() does when a read hits a limit, what pr() says while GitHub has not worked out
// whether a pull request merges, and the lists read over REST.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, RateLimited } from '../adapters/github.mjs';

const SHA = 'a'.repeat(40);
const pull = (more = {}) => ({ title: 'T', state: 'open', merged: false, mergeable: true, mergeable_state: 'clean', changed_files: 1,
  head: { ref: 'of/x', sha: SHA, repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } }, ...more });
const done = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });

// answer(path, args): the parsed answer of one gh call; an Error is thrown. Git answers from `gitOut`.
function hub(answer, opts = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    const line = args.join(' ');
    if (line.startsWith('rev-parse --verify')) return `${SHA}\n`;
    if (line.startsWith('ls-tree')) return '.github/workflows/ci.yml\n';
    if (args[0] === 'show') return 'on: pull_request\n';
    return '';
  };
  const kernel = { gh: async args => {
    calls.push(args.join(' '));
    const got = answer(args[0] === 'api' ? args[1] : args.join(' '), args);
    if (got instanceof Error) throw got;
    return typeof got === 'string' ? got : JSON.stringify(got);
  } };
  return { calls, g: github({ repo: 'o/r', run, kernel, base: 'main', ...opts }) };
}
const green = path => (/pulls\/7$/.test(path) ? pull() : /commits\/a+\/check-runs/.test(path) ? { check_runs: [done('lint')] }
  : /\/status\?/.test(path) ? { statuses: [] } : /rules\/branches/.test(path) ? [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'lint' }] } }]
    : /actions\/runs\?head_sha/.test(path) ? { workflow_runs: [{ id: 1, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success' }] }
      : /commits\?sha=main/.test(path) ? [{ sha: 'm1' }] : /commits\/m1\/check-runs/.test(path) ? { check_runs: [done('lint')] }
        : /commits\/main\/check-runs/.test(path) ? { check_runs: [done('test')] } : /^repos\/o\/r$/.test(path) ? {} : '');

for (const [what, read] of [['the rules of the branch', /rules\/branches/], ['the runs of the head', /actions\/runs\?head_sha/]]) {
  test(`a merge is refused when the read of ${what} hits a limit`, async () => {
    const limit = new RateLimited(Date.now() + 60_000);
    const { g, calls } = hub(path => (read.test(path) ? limit : green(path)));
    await assert.rejects(g.merge(7, { method: 'squash' }), e => e === limit);
    assert.ok(!calls.some(c => c.startsWith('pr merge')), calls.join('\n'));
  });
}

test('with every read answered that pull request merges; a changed-file list that cannot be read sends the merge with the login, and main is not read', async () => {
  const seen = [];
  const run = async (cmd, args) => (args[1] === '--verify' ? `${SHA}\n` : args[0] === 'ls-tree' ? '' : '');
  const kernel = { gh: async (args, o) => {
    if (args[0] === 'pr') { seen.push(['merge', !!o.workflows]); return ''; }
    if (/\/files/.test(args[1])) { seen.push(['files']); throw new Error('gh exited 1: HTTP 500'); }
    if (/commits\?sha=main/.test(args[1])) seen.push(['main']);
    return JSON.stringify(green(args[1]));
  } };
  const g = github({ repo: 'o/r', run, kernel, base: 'main', mergeToken: async () => null });
  assert.equal(await g.merge(7, { method: 'squash' }), 'merged');
  assert.deepEqual(seen, [['files'], ['merge', true]]);
});

test('pr() looks again while GitHub has not worked out mergeability, and says unknown after the third look', async () => {
  let looks = 0;
  const unknown = pull({ mergeable: null, mergeable_state: 'unknown' });
  const late = hub(path => (/pulls\/7$/.test(path) ? (++looks < 3 ? unknown : pull({ mergeable_state: 'behind' })) : green(path)), { limits: { unknownMs: 1 } });
  const known = await late.g.pr(7);
  assert.deepEqual([looks, known.behind, 'unknown' in known], [3, true, false]);
  looks = 0;
  const never = hub(path => (/pulls\/7$/.test(path) ? (looks++, unknown) : green(path)), { limits: { unknownMs: 1 } });
  assert.equal((await never.g.pr(7)).unknown, true);
  assert.equal(looks, 3);
});

test('mergeIfReady reads again while the state is unknown', async () => {
  let looks = 0;
  const { g } = hub(path => (/pulls\/7$/.test(path) && ++looks === 1 ? pull({ mergeable: null, mergeable_state: 'unknown' }) : green(path)), { limits: { unknownMs: 1 } });
  assert.equal(await g.mergeIfReady(7), 'merged');
});

test('a commit status keeps its link', async () => {
  const { g } = hub(path => (/\/status\?/.test(path) ? { statuses: [{ context: 'preview', state: 'success', target_url: 'https://example.test/p' }] } : green(path)));
  assert.equal((await g.view(7)).statusCheckRollup.find(c => c.context === 'preview').targetUrl, 'https://example.test/p');
});

test('the open pull requests, their heads and the one of a branch are read over REST, never with gh pr list', async () => {
  const open = [{ number: 7, html_url: 'u7', body: null, head: { ref: 'of/x', sha: SHA }, base: { ref: 'main' } }, { number: 8, html_url: 'u8', body: 'b', head: { ref: 'desk/y', sha: 'b'.repeat(40) }, base: { ref: 'main' } }];
  const { g, calls } = hub(path => (/pulls\?state=open&head=o:of%2Fx/.test(path) ? [open[0]] : /pulls\?state=open&head=/.test(path) ? [] : /pulls\?state=open/.test(path) ? open
    : /\/status\?/.test(path) ? { statuses: [{ context: 'screen', state: 'success' }] } : ''));
  assert.deepEqual(await g.openPrs('of/'), [{ number: 7, head: 'of/x' }]);
  assert.deepEqual((await g.prHeads())[0], { number: 7, branch: 'of/x', commit: SHA, base: 'main', contexts: ['screen'] });
  assert.deepEqual(await g.findPr('of/x'), { number: 7, url: 'u7', body: '' });
  assert.equal(await g.findPr('none'), null);
  assert.ok(calls.every(c => c.startsWith('api repos/o/r/')), calls.join('\n'));
});

test('mergeIfReady names what blocks a pull request the host calls blocked: a missing approval, not only the word', async () => {
  const rules = [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }];
  const { g } = hub(path => (/pulls\/7$/.test(path) ? pull({ mergeable_state: 'blocked' }) : /rules\/branches/.test(path) ? rules : /pulls\/7\/reviews/.test(path) ? [{ state: 'COMMENTED', user: { login: 'x' } }] : green(path)));
  const said = await g.mergeIfReady(7);
  assert.match(said, /the host says blocked/);
  assert.match(said, /need 1 approving review, and it has 0/);
});

test('mergeIfReady names a required check that is red on the head and on main too: the host holds the merge, the engine does not count it', async () => {
  const rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }];
  const red = path => (/check-runs/.test(path) ? { check_runs: [done('gate', 'failure')] } : /pulls\/7$/.test(path) ? pull({ mergeable_state: 'blocked' }) : /rules\/branches/.test(path) ? rules : green(path));
  const said = await hub(red).g.mergeIfReady(7);
  assert.match(said, /the host says blocked/);
  assert.match(said, /required check gate is red on the head/);
});

test('mergeIfReady says the reason could not be read when GitHub refuses the read (a rate limit), instead of naming nothing', async () => {
  const limited = path => { if (/pulls\/7$/.test(path)) return pull({ mergeable_state: 'blocked' }); if (/rules\/branches|check-runs/.test(path)) throw new Error('API rate limit exceeded (HTTP 403)'); return green(path); };
  const said = await hub(limited).g.mergeIfReady(7);
  assert.match(said, /the host says blocked/);
  assert.match(said, /the reason could not be read \(.*rate limit/);
});
