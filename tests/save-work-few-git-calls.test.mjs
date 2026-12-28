// A save reads each changed file back against its commit. It did so with two git calls for each file; a worktree with many changed
// files started hundreds of git processes (live, 2026-12-26: saves of stopped runs took a tenth of the engine's time).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveWork } from '../adapters/agent/save-work.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

test('a save of 60 changed files reads them back with a few git calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-sw-')), repo = join(root, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  for (let i = 0; i < 30; i++) writeFileSync(join(repo, `old-${i}.txt`), 'one\n');
  g(repo, 'add', '.');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'start');
  for (let i = 0; i < 30; i++) writeFileSync(join(repo, `old-${i}.txt`), 'two\n');
  for (let i = 0; i < 30; i++) writeFileSync(join(repo, `new-${i}.txt`), 'new\n');
  const calls = [];
  const git = (...a) => { calls.push(a[0]); return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=none', ...a], { cwd: repo, encoding: 'utf8' }); };
  const got = await saveWork({ path: repo, git, words: async () => [], kept: join(root, 'kept') });
  assert.equal(got.whole, true);
  assert.equal(got.files.filter(f => f.where === 'commit').length, 60, 'every file is in the commit');
  assert.ok(calls.filter(c => c === 'hash-object').length <= 2, `${calls.filter(c => c === 'hash-object').length} hash-object calls`);
  assert.ok(calls.filter(c => c === 'rev-parse').length <= 1, 'no rev-parse for each file');
});
