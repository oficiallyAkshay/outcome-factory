// A worktree of a bare clone inherits core.bare=true, so every status, add and commit there died with
// "fatal: this operation must be run in a work tree": the step broke 4 times with no cause and a retry met the same fault.
// open() sets core.bare=false in the worktree's own config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { exec } from '../adapters/exec.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

test('a run worktree of a bare clone is a work tree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-tree-'));
  const src = join(root, 'src'), bare = join(root, 'repo.git');
  mkdirSync(src);
  g(src, 'init', '-q', '-b', 'main');
  g(src, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(root, 'clone', '-q', '--bare', src, bare);
  const wt = worktrees({ repo: bare, dir: join(bare, '.worktrees'), base: 'HEAD' });
  const path = await wt.open('T-1#1', 'T-1');
  assert.equal(g(path, 'status', '--porcelain').trim(), '', 'git works in the folder');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  assert.ok((await wt.save('T-1#1')).whole, 'the edits are saved');
  assert.equal(g(path, 'branch', '--show-current').trim(), 'of/b-cd4a8a25abc2');
});

test('a kept worktree of a bare clone that still inherits core.bare is repaired on reuse, and the old fault has its own cause code', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-tree-'));
  const src = join(root, 'src'), bare = join(root, 'repo.git');
  mkdirSync(src);
  g(src, 'init', '-q', '-b', 'main');
  g(src, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(root, 'clone', '-q', '--bare', src, bare);
  const wt = worktrees({ repo: bare, dir: join(bare, '.worktrees'), base: 'HEAD' });
  const path = await wt.open('T-1#1', 'T-1');
  g(path, 'config', '--worktree', '--unset', 'core.bare'); // a worktree made before the repair
  const e = await exec('git', ['status', '--porcelain'], { cwd: path }).then(() => null, x => x);
  assert.equal(e.code, 128);
  assert.equal(e.faultCause, 'not-a-work-tree');
  assert.equal(await wt.open('T-1#1', 'T-1'), path, 'the worktree is kept');
  assert.equal(g(path, 'status', '--porcelain').trim(), '', 'git works in the folder again');
});

test('saving a kept worktree of a bare clone that lost its core.bare repair works without a reopen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-tree-'));
  const src = join(root, 'src'), bare = join(root, 'repo.git');
  mkdirSync(src);
  g(src, 'init', '-q', '-b', 'main');
  g(src, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(root, 'clone', '-q', '--bare', src, bare);
  const wt = worktrees({ repo: bare, dir: join(bare, '.worktrees'), base: 'HEAD' });
  const path = await wt.open('T-1#1', 'T-1');
  g(path, 'config', '--worktree', '--unset', 'core.bare');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  assert.ok((await wt.save('T-1#1')).whole, 'the edits are saved');
});
