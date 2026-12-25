// An agent that checked out the ticket's own branch name and committed there, while the run's branch held a commit the
// agent's branch lacks: adopt() joins both, so no commit is dropped and the run ends on its own branch (no worktree-branch fault).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktrees } from '../adapters/agent/worktree.mjs';

const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=none', ...a], { cwd, encoding: 'utf8' });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'of-adopt-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, 'commit', '-q', '--allow-empty', '-m', 'start');
  return { wt: worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD' }) };
}

test('adopt joins a diverged run branch and the ticket branch, and keeps both commits', async () => {
  const { wt } = setup();
  const path = await wt.open('T-1#1', 'T-1');
  const own = wt.branch('T-1#1', 'T-1');
  writeFileSync(join(path, 'a.txt'), 'first\n');
  g(path, 'add', 'a.txt'); g(path, 'commit', '-q', '-m', 'first');
  g(path, 'checkout', '-q', '-b', 'of/T-1', 'main'); // the agent's branch lacks the run branch's commit
  writeFileSync(join(path, 'b.txt'), 'second\n');
  g(path, 'add', 'b.txt'); g(path, 'commit', '-q', '-m', 'second');
  assert.equal(await wt.adopt('T-1#1', 'T-1'), true);
  assert.equal(await wt.branchAt('T-1#1', 'T-1'), own);
  assert.equal(g(path, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').sort().join(), 'a.txt,b.txt');
});

test('adopt leaves a conflicting pair alone and the worktree clean', async () => {
  const { wt } = setup();
  const path = await wt.open('T-1#1', 'T-1');
  writeFileSync(join(path, 'a.txt'), 'one\n');
  g(path, 'add', 'a.txt'); g(path, 'commit', '-q', '-m', 'one');
  g(path, 'checkout', '-q', '-b', 'of/T-1', 'main');
  writeFileSync(join(path, 'a.txt'), 'two\n');
  g(path, 'add', 'a.txt'); g(path, 'commit', '-q', '-m', 'two');
  assert.equal(await wt.adopt('T-1#1', 'T-1'), false);
  assert.equal(g(path, 'status', '--porcelain').trim(), '');
  assert.equal(await wt.branchAt('T-1#1', 'T-1'), 'of/T-1');
});
