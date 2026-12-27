// A branch that holds a merge commit, in a repository that merges by rebase only, is made one commit with REST only (adapters/github.mjs
// oneCommit): no checkout, so it runs on any machine, and no force push by a job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';

useKernel(createKernel);

// A fake GitHub: `methods` the repository allows, `commits` of the pull request (parents per commit), `behind` commits main has that the head lacks.
function world({ methods = { allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: true }, parents = [1, 2], behind = 0, moved = false, conflict = false } = {}) {
  const calls = [];
  let branch = 'head1';
  const run = async (cmd, args) => {
    const line = args.join(' ');
    calls.push(line);
    const out = x => JSON.stringify(x);
    if (args.includes('rate_limit')) return out({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (/repos\/o\/r$/.test(line)) return out({ full_name: 'o/r', ...methods });
    if (/pulls\/7\/commits/.test(line)) return out(parents.map((n, i) => ({ sha: `c${i}`, parents: Array.from({ length: n }, (_, j) => ({ sha: `p${j}` })) })));
    if (/pulls\/7$/.test(line)) return out({ number: 7, state: 'open', title: 'Add the sum', head: { sha: 'head1', ref: 'of/b-1' }, base: { ref: 'main' } });
    if (/git\/ref\/heads\/of\/b-1/.test(line)) return out({ object: { sha: moved ? 'other' : branch } });
    if (/git\/ref\/heads\/main/.test(line)) return out({ object: { sha: 'main1' } });
    if (/compare\//.test(line)) return out({ behind_by: behind });
    if (/-f base=of\/b-1/.test(line)) { if (conflict) throw Object.assign(new Error('gh exited 1: Merge conflict (HTTP 409)'), { out: '' }); branch = 'merged1'; return out({ sha: 'merged1' }); }
    if (/git\/commits\/(head1|merged1)$/.test(line)) return out({ tree: { sha: `tree-${line.split('/').at(-1)}` }, author: { name: 'Ada', email: 'noreply@example.test' } });
    if (/git\/commits /.test(line + ' ')) return out({ sha: 'one1' });
    if (/-X PATCH/.test(line)) { branch = 'one1'; return out({}); }
    throw new Error(`unexpected call: ${line}`);
  };
  return { calls, run, g: github({ repo: 'o/r', run }), at: () => branch };
}

test('a branch with a merge commit becomes one commit on the newest main: its tree, main as the parent, the title and the author of the head', async () => {
  const w = world();
  assert.deepEqual(await w.g.oneCommit(7), { head: 'one1' });
  const made = w.calls.find(c => /git\/commits /.test(`${c} `) && c.includes('parents[]'));
  assert.match(made, /message=Add the sum/);
  assert.match(made, /tree=tree-head1/);
  assert.match(made, /parents\[\]=main1/);
  assert.match(made, /author\[name\]=Ada/);
  assert.equal(w.at(), 'one1');
  assert.ok(w.calls.some(c => /-X PATCH .*git\/refs\/heads\/of\/b-1 .*sha=one1.*force=true/.test(c)));
});

test('main is merged into the branch first when it moved, and the commit has the tree of that merge', async () => {
  const w = world({ behind: 3 });
  assert.deepEqual(await w.g.oneCommit(7), { head: 'one1' });
  assert.match(w.calls.find(c => c.includes('parents[]')), /tree=tree-merged1/);
});

test('a conflict with main, a branch that moved, a branch with no merge commit and a repository that allows a squash change nothing', async () => {
  const none = async w => { assert.equal(await w.g.oneCommit(7), false); assert.ok(!w.calls.some(c => /-X PATCH/.test(c)), 'the branch is never written'); };
  await none(world({ behind: 1, conflict: true }));
  await none(world({ moved: true }));
  await none(world({ parents: [1, 1] }));
  await none(world({ methods: { allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: true } }));
});
