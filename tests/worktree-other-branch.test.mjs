// A run stopped with "the run's worktree is on branch of/replay-check-test, not its own branch": the agent made a branch of its own name under of/. Its commits are the run's work, so the run's branch takes them and the worktree goes back to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktrees, branchFor } from '../adapters/agent/worktree.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'of-other-'));
  const src = join(root, 'src'), bare = join(root, 'repo.git');
  mkdirSync(src);
  g(src, 'init', '-q', '-b', 'main');
  g(src, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(root, 'clone', '-q', '--bare', src, bare);
  return worktrees({ repo: bare, dir: join(bare, '.worktrees'), base: 'HEAD' });
};

test('a worktree the agent moved to another of/ branch goes back to its own branch with its commits', async () => {
  const wt = setup();
  const path = await wt.open('T-2#1', 'T-2');
  g(path, 'checkout', '-q', '-b', 'of/replay-check-test');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  g(path, 'add', 'a.txt');
  g(path, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'work');
  assert.equal(await wt.branchAt('T-2#1', 'T-2'), 'of/replay-check-test');
  assert.equal(await wt.adopt('T-2#1', 'T-2'), true);
  assert.equal(await wt.branchAt('T-2#1', 'T-2'), branchFor('T-2'));
  assert.equal(g(path, 'log', '-1', '--format=%s').trim(), 'work');
});

test('a worktree on a branch outside of/ is not adopted', async () => {
  const wt = setup();
  const path = await wt.open('T-3#1', 'T-3');
  g(path, 'checkout', '-q', '--detach'); g(path, 'checkout', '-q', '-b', 'trunk');
  assert.equal(await wt.adopt('T-3#1', 'T-3'), false);
});
