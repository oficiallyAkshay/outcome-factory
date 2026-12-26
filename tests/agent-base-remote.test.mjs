import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const plenty = { resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } };
function hub(opts) {
  const calls = [];
  const run = async (cmd, args) => { calls.push([cmd, ...args].join(' ')); return args[0] === 'api' ? JSON.stringify(plenty) : args[0] === 'rev-parse' ? 'abc\n' : args[0] === 'rev-list' && args.includes('--max-parents=0') ? 'r0\n' : args[0] === 'pr' && args[1] === 'list' ? '[]' : ''; };
  return { calls, g: github({ repo: 'o/r', run, ...opts }) };
}

test('agent.base and agent.remote reach the GitHub adapter: the diff, the named check, the push and the pull request use them', async () => {
  const { g, calls } = hub({ base: 'develop', remote: 'upstream' });
  await g.diff({ branch: 'of/b-cd4a8a25abc2' });
  await g.named('x');
  await g.push({ branch: 'of/b-cd4a8a25abc2' });
  await g.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'b' });
  assert.ok(calls.some(c => c.includes(' log -p ') && c.endsWith('upstream/develop..abc')), calls.join('\n'));
  assert.ok(calls.some(c => c.startsWith('git grep') && c.endsWith('upstream/develop')));
  assert.ok(calls.some(c => c.startsWith('git ls-remote upstream')));
  assert.ok(calls.some(c => c.includes('pr create') && c.includes('--base develop')));
});

test('with no agent.base the adapter keeps the remote default branch (origin/HEAD) and names no pull request base', async () => {
  const { g, calls } = hub({});
  await g.diff({ branch: 'b' });
  await g.openPr({ branch: 'b', title: 't', body: 'b' });
  assert.ok(calls.some(c => c.endsWith('origin/HEAD..abc')));
  assert.ok(!calls.some(c => c.includes('--base')));
});
