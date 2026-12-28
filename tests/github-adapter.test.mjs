// The adapter on a stand-in kernel: what pr() says while GitHub has not worked out whether a pull request merges, and the lists
// read over REST.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github } from '../adapters/github.mjs';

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


test('runWorkflow starts the workflow file on the default branch, and workflowRuns reads only the runs made since a time', async () => {
  const when = Date.parse('2026-12-28T10:00:00Z');
  const h = hub(path => (/workflows\/release\.yml\/runs/.test(path) ? { workflow_runs: [
    { html_url: 'https://github.com/o/r/actions/runs/2', status: 'completed', conclusion: 'failure', created_at: '2026-12-28T10:01:00Z' },
    { html_url: 'https://github.com/o/r/actions/runs/1', status: 'completed', conclusion: 'success', created_at: '2026-12-28T09:00:00Z' }] } : /^repos\/o\/r$/.test(path) ? { default_branch: 'main' } : ''));
  await h.g.runWorkflow('release.yml');
  assert.ok(h.calls.some(c => /api -X POST .*actions\/workflows\/release\.yml\/dispatches -f ref=main/.test(c)), h.calls.join('\n'));
  assert.deepEqual(await h.g.workflowRuns('release.yml', when), [{ url: 'https://github.com/o/r/actions/runs/2', status: 'completed', conclusion: 'failure' }]);
  await assert.rejects(github({ run: async () => '', kernel: { gh: async () => '' } }).runWorkflow('release.yml'), /no repository/);
});
