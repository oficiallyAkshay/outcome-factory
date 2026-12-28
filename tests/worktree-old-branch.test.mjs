// A worktree kept from before the engine branch left the ticket id (of/<ticket>) was reused as it was, so the step ended
// "the run's worktree is on branch of/T-1, not its own branch of/b-..." on every retry. A reused worktree moves to its own branch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktrees, branchFor } from '../adapters/agent/worktree.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'of-old-'));
  const src = join(root, 'src'), bare = join(root, 'repo.git');
  mkdirSync(src);
  g(src, 'init', '-q', '-b', 'main');
  g(src, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(root, 'clone', '-q', '--bare', src, bare);
  return worktrees({ repo: bare, dir: join(bare, '.worktrees'), base: 'HEAD' });
};

test('a kept worktree on the old ticket-named branch is moved to its own branch, keeping its commits', async () => {
  const wt = setup();
  const path = await wt.open('T-1#1', 'T-1');
  g(path, 'branch', '-m', 'of/T-1');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  g(path, 'add', 'a.txt');
  g(path, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'work');
  assert.equal(await wt.branchAt('T-1#1', 'T-1'), 'of/T-1');
  assert.equal(await wt.open('T-1#1', 'T-1'), path);
  assert.equal(await wt.branchAt('T-1#1', 'T-1'), branchFor('T-1'));
  assert.equal(g(path, 'log', '-1', '--format=%s').trim(), 'work');
});
