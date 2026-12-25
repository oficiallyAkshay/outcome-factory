// The run record of OSS-5351 (build/merged): the checkout held the run branch only as the remote's copy, so the merge found no
// local branch and refused the head as "not the commit the engine pushed (none)". The remote copy is the engine's push.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
const github = opts => realGithub({ ...opts, run: viaPrView(opts.run) });
const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });
const plenty = { resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } };

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'of-no-local-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { stdio: 'pipe' });
  const seed = join(root, 'seed');
  execFileSync('git', ['clone', '-q', origin, seed], { stdio: 'pipe' });
  git(seed, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(seed, 'a.txt'), '1\n'); git(seed, 'add', 'a.txt'); git(seed, 'commit', '-q', '-m', 'first');
  git(seed, 'checkout', '-q', '-b', 'of/b-1');
  writeFileSync(join(seed, 'b.txt'), '2\n'); git(seed, 'add', 'b.txt'); git(seed, 'commit', '-q', '-m', 'work');
  git(origin, 'fetch', '-q', seed, 'main:main', 'of/b-1:of/b-1'); // the bare remote takes the refs by fetch
  const engine = join(root, 'engine');
  execFileSync('git', ['clone', '-q', origin, engine], { stdio: 'pipe' }); // holds origin/of/b-1 only, no local branch
  return { engine, head: git(seed, 'rev-parse', 'HEAD').trim() };
}

const merger = (engine, headRefOid) => {
  const calls = [];
  const run = async (cmd, args, o) => {
    if (cmd === 'git') return execFileSync('git', [...ID, ...args], { ...o, encoding: 'utf8' });
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('title,state')) return JSON.stringify({ title: 'Do it', state: 'OPEN', headRefName: 'of/b-1', headRefOid, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
    if (line.includes('/compare/')) return JSON.stringify({ files: [], commits: [] });
    if (line.includes('--json files')) return JSON.stringify({ files: [{ path: 'b.txt' }] });
    if (line.includes('commits/main/check-runs')) return JSON.stringify({ check_runs: [] });
    return '';
  };
  return { calls, g: github({ repo: 'o/r', run, cwd: engine, base: 'main' }) };
};

test('merge: a branch held only as the remote copy is the engine\'s push, and merges', async () => {
  const { engine, head } = setup();
  assert.throws(() => git(engine, 'rev-parse', '--verify', 'refs/heads/of/b-1'));
  const { g, calls } = merger(engine, head);
  await g.merge(9, { method: 'squash' });
  assert.ok(calls.find(c => c.includes('pr merge'))?.includes(`--match-head-commit ${head}`));
});

test('merge: with no copy of the branch here the engine reads it from the remote and merges', async () => {
  const { engine, head } = setup();
  git(engine, 'update-ref', '-d', 'refs/remotes/origin/of/b-1');
  const { g, calls } = merger(engine, head);
  await g.merge(9, { method: 'squash' });
  assert.ok(calls.find(c => c.includes('pr merge'))?.includes(`--match-head-commit ${head}`));
});

test('merge: with no copy of the branch here or on the remote the head is still refused', async () => {
  const { engine, head } = setup();
  git(engine, 'update-ref', '-d', 'refs/remotes/origin/of/b-1');
  execFileSync('git', ['--git-dir', git(engine, 'remote', 'get-url', 'origin').trim(), 'update-ref', '-d', 'refs/heads/of/b-1'], { stdio: 'pipe' });
  const { g } = merger(engine, head);
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.faultCause === 'head-moved' && /\(none\)/.test(e.message));
});
