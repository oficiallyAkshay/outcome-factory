// A run that moves to another machine takes only commits: save() turns the worktree's edits into one commit on the run's branch,
// and never commits a run's own folders (.proof, .report).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktrees } from '../adapters/agent/worktree.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

test('save commits the edits of a run worktree and leaves its own folders out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-save-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'start');
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD' });
  const path = await wt.open('T-1#1', 'T-1');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  mkdirSync(join(path, '.proof'));
  writeFileSync(join(path, '.proof', 'p.md'), 'note\n');
  const before = g(path, 'rev-parse', 'HEAD');
  await wt.save('T-1#1');
  assert.notEqual(g(path, 'rev-parse', 'HEAD'), before, 'a commit was made');
  assert.equal(g(path, 'ls-tree', '-r', '--name-only', 'HEAD').trim(), 'a.txt');
  assert.equal(g(path, 'status', '--porcelain', '--untracked-files=no').trim(), '');
  await wt.save('T-1#1'); // nothing to save: no second commit
  assert.equal(g(path, 'rev-list', '--count', 'HEAD').trim(), '2');
  await wt.save('T-2#1'); // no worktree: nothing happens
});
