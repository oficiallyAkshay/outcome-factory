// A clean pull request the engine merges itself (src/steps.mjs, after its agent was sent back once) must use a merge method the
// repository allows. A repository that refuses squash merges made the engine's merge fail every time, so the agent was sent back again and again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { github, useKernel } from '../adapters/github.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';
import { createKernel } from '../src/github-kernel.mjs';

useKernel(createKernel);

function world(flags) {
  const calls = [];
  const run = viaPrView(async (cmd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'api' && /^repos\/o\/r$/.test(args[1])) return JSON.stringify({ private: true, default_branch: 'main', ...flags });
    if (args[0] === 'api') return '[]';
    return '';
  });
  return { calls, g: github({ repo: 'o/r', run }) };
}

test('the engine merges with rebase when the repository refuses squash merges', async () => {
  const { g, calls } = world({ allow_squash_merge: false, allow_rebase_merge: true, allow_merge_commit: false });
  await g.mergePr(79, 'abc');
    const merge = calls.find(c => c.startsWith('pr merge'));
  assert.match(merge, /--rebase/);
  assert.doesNotMatch(merge, /--squash/);
});

test('the engine still squashes when the repository allows it', async () => {
  const { g, calls } = world({ allow_squash_merge: true, allow_rebase_merge: true, allow_merge_commit: true });
  await g.mergePr(79, 'abc');
  assert.match(calls.find(c => c.startsWith('pr merge')), /--squash/);
});

const RULES = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }];
function ruled(rules, merge = () => '') {
  const calls = [];
  const run = viaPrView(async (cmd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'pr' && args[1] === 'merge') return merge(args);
    if (args[0] === 'api' && /^repos\/o\/r$/.test(args[1])) return JSON.stringify({ private: true, default_branch: 'main', allow_squash_merge: true });
    if (args[0] === 'api' && /rules\/branches/.test(args[1])) return JSON.stringify(rules);
    return args[0] === 'api' ? '[]' : '';
  });
  return { merges: () => calls.filter(c => c.startsWith('pr merge')), g: github({ repo: 'o/r', run }) };
}

test('auto-merge is asked for only where a required check holds the merge: elsewhere GitHub would merge at once', async () => {
  const held = ruled(RULES), open = ruled([]);
  assert.equal(await held.g.armMerge(79, 'abc', 'main'), true);
  assert.equal(held.merges().length, 1);
  assert.match(held.merges()[0], /--auto --squash --match-head-commit abc/);
  assert.equal(await open.g.armMerge(79, 'abc', 'main'), false);
  assert.deepEqual(open.merges(), []);
});

test('a repository that does not allow auto-merge is asked once a day, and another refusal is thrown', async () => {
  const off = ruled(RULES, () => { throw new Error('GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)'); });
  assert.equal(await off.g.armMerge(79, 'abc', 'main'), false);
  assert.equal(await off.g.armMerge(80, 'def', 'main'), false);
  assert.equal(off.merges().length, 1);
  const bad = ruled(RULES, () => { throw new Error('GraphQL: Pull request is in draft'); });
  await assert.rejects(bad.g.armMerge(79, 'abc', 'main'), /draft/);
});
