// A run that moves to another machine takes only commits: save() turns the worktree's edits into one commit on the run's branch,
// and never commits a run's own folders (.proof, .report).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec } from '../adapters/exec.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

test('save commits the edits of a run worktree and leaves its own folders out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-save-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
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

// A repository with a remote address; the run function sees every push and answers it itself, so no push leaves the test.
function withRemote(answer) {
  const root = mkdtempSync(join(tmpdir(), 'of-save-push-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(repo, 'remote', 'add', 'origin', join(root, 'remote.git'));
  const pushes = [];
  const run = async (cmd, args, o) => {
    if (args.includes('push')) { pushes.push(args.slice(args.indexOf('push') + 1)); return answer(); }
    if (args.includes('ls-remote')) return '';
    return exec(cmd, args, o);
  };
  return { root, repo, pushes, wt: worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', run }) };
}

test('save pushes the saved head to the run branch before it counts as whole', async () => {
  const { pushes, wt } = withRemote(async () => '');
  const path = await wt.open('T-3#1', 'T-3');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-3#1', 'T-3');
  assert.equal(saved.whole, true);
  assert.deepEqual(pushes, [['-q', 'origin', 'HEAD:refs/heads/of/b-ad567e4e8cd1']]);
  assert.equal(g(path, 'rev-parse', 'HEAD').trim(), saved.head);
});

test('save is not whole when the push of the saved head is refused', async () => {
  const { wt } = withRemote(async () => { throw new Error('push refused'); });
  const path = await wt.open('T-4#1', 'T-4');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  await assert.rejects(() => wt.save('T-4#1', 'T-4'), e => e.saved?.whole === false && /branch of\/b-e51a27ff6c90 could not be saved/.test(e.message));
});
