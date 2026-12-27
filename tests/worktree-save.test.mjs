// A run that moves to another machine takes only commits: save() turns the worktree's edits into one commit on the run's branch,
// and never commits a run's own folders (.proof, .report).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec } from '../adapters/exec.mjs';
import { worktrees, branchFor } from '../adapters/agent/worktree.mjs';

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

test('save takes in a branch the other machine moved on, then pushes: the save is whole', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-save-moved-'));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), other = join(root, 'other');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(root, 'init', '-q', '--bare', remote);
  g(repo, 'remote', 'add', 'origin', remote);
  // A push is a fast-forward-only fetch into the bare remote: the same refusal git gives, with no hook between.
  const run = async (cmd, args, o) => {
    const at = args.indexOf('push');
    if (at >= 0) {
      const dir = args[args.indexOf('-C') + 1], ref = args[args.length - 1].split(':')[1];
      return exec('git', ['-C', remote, 'fetch', '-q', dir, `HEAD:${ref}`], o);
    }
    return exec(cmd, args, o);
  };
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', run });
  const path = await wt.open('T-6#1', 'T-6');
  const b6 = branchFor('T-6');
  g(remote, 'fetch', '-q', path, `HEAD:refs/heads/${b6}`);
  g(root, 'clone', '-q', remote, other);
  g(other, 'checkout', '-q', b6);
  writeFileSync(join(other, 'b.txt'), 'theirs\n');
  g(other, 'add', 'b.txt');
  g(other, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'of: unfinished');
  g(remote, 'fetch', '-q', other, `+HEAD:refs/heads/${b6}`);
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-6#1', 'T-6');
  assert.equal(saved.whole, true);
  assert.equal(g(remote, 'rev-parse', `refs/heads/${b6}`).trim(), saved.head);
  assert.equal(g(path, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').sort().join(), 'a.txt,b.txt');
});

test('save keeps its own lines when the other machine moved the branch and edited the same file', async () => {
  const b7 = branchFor('T-7');
  const root = mkdtempSync(join(tmpdir(), 'of-save-clash-'));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), other = join(root, 'other');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(root, 'init', '-q', '--bare', remote);
  g(repo, 'remote', 'add', 'origin', remote);
  // A push is a fast-forward-only fetch into the bare remote: the same refusal git gives, with no hook between.
  const run = async (cmd, args, o) => {
    const at = args.indexOf('push');
    if (at >= 0) {
      const dir = args[args.indexOf('-C') + 1], ref = args[args.length - 1].split(':')[1];
      return exec('git', ['-C', remote, 'fetch', '-q', dir, `HEAD:${ref}`], o);
    }
    return exec(cmd, args, o);
  };
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', run });
  g(root, 'init', '-q', '--bare', join(root, 'remote.git'));
  const path = await wt.open('T-7#1', 'T-7');
  g(remote, 'fetch', '-q', path, `HEAD:refs/heads/${b7}`);
  g(root, 'clone', '-q', remote, other);
  g(other, 'checkout', '-q', b7);
  writeFileSync(join(other, 'a.txt'), 'theirs\n');
  g(other, 'add', 'a.txt');
  g(other, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'of: unfinished');
  g(remote, 'fetch', '-q', other, `+HEAD:refs/heads/${b7}`);
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-7#1', 'T-7');
  assert.equal(saved.whole, true);
  assert.equal(g(remote, 'rev-parse', `refs/heads/${b7}`).trim(), saved.head);
  assert.equal(g(path, 'show', 'HEAD:a.txt'), 'work\n');
  assert.equal(g(path, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').sort().join(), 'a.txt');
});

test('save keeps its own side when the other machine edited a file this run deleted', async () => {
  const b8 = branchFor('T-8');
  const root = mkdtempSync(join(tmpdir(), 'of-save-del-'));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), other = join(root, 'other');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'notes'));
  writeFileSync(join(repo, 'notes', 'p.md'), 'one\n');
  g(repo, 'add', '.');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'start');
  g(root, 'init', '-q', '--bare', remote);
  g(repo, 'remote', 'add', 'origin', remote);
  const run = async (cmd, args, o) => {
    if (args.indexOf('push') >= 0) {
      const dir = args[args.indexOf('-C') + 1], ref = args[args.length - 1].split(':')[1];
      return exec('git', ['-C', remote, 'fetch', '-q', dir, `HEAD:${ref}`], o);
    }
    return exec(cmd, args, o);
  };
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', run });
  const path = await wt.open('T-8#1', 'T-8');
  g(remote, 'fetch', '-q', path, `HEAD:refs/heads/${b8}`);
  g(root, 'clone', '-q', remote, other);
  g(other, 'checkout', '-q', b8);
  writeFileSync(join(other, 'notes', 'p.md'), 'theirs\n');
  g(other, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-am', 'of: unfinished');
  g(remote, 'fetch', '-q', other, `+HEAD:refs/heads/${b8}`);
  g(path, 'rm', '-q', 'notes/p.md');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-8#1', 'T-8');
  assert.equal(saved.whole, true);
  assert.equal(g(remote, 'rev-parse', `refs/heads/${b8}`).trim(), saved.head);
  assert.equal(g(path, 'ls-tree', '-r', '--name-only', 'HEAD').trim(), 'a.txt');
});

test('save held by the engine pace is a wait with no saved fault, so no alarm', async () => {
  const { wt } = withRemote(async () => { throw new Error('GitHub writes go out at the engine pace, so GitHub does not refuse them: the next try is at 06:36 UTC.'); });
  const path = await wt.open('T-9#1', 'T-9');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  await assert.rejects(() => wt.save('T-9#1', 'T-9'), e => !e.saved && !/could not be saved/.test(e.message) && /engine pace/.test(e.message));
});

test('save names the push fault, not the fetch of a branch the remote does not hold', async () => {
  const { root, wt } = withRemote(async () => { throw new Error('remote hung up'); });
  g(root, 'init', '-q', '--bare', join(root, 'remote.git'));
  const path = await wt.open('T-10#1', 'T-10');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  await assert.rejects(() => wt.save('T-10#1', 'T-10'), e => e.saved?.whole === false && /remote hung up/.test(e.message) && !/couldn't find remote ref/.test(e.message));
});

test('save keeps its own side when the other machine committed a run-only file this run left on disk, ignored', async () => {
  const b9 = branchFor('T-9');
  const root = mkdtempSync(join(tmpdir(), 'of-save-ign-'));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), other = join(root, 'other');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'x.txt'), 'one\n');
  g(repo, 'add', '.');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'start');
  g(root, 'init', '-q', '--bare', remote);
  g(repo, 'remote', 'add', 'origin', remote);
  const run = async (cmd, args, o) => {
    if (args.indexOf('push') >= 0) {
      const dir = args[args.indexOf('-C') + 1], ref = args[args.length - 1].split(':')[1];
      return exec('git', ['-C', remote, 'fetch', '-q', dir, `HEAD:${ref}`], o);
    }
    return exec(cmd, args, o);
  };
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', run });
  const path = await wt.open('T-9#1', 'T-9');
  g(remote, 'fetch', '-q', path, `HEAD:refs/heads/${b9}`);
  g(root, 'clone', '-q', remote, other);
  g(other, 'checkout', '-q', b9);
  mkdirSync(join(other, '.proof'));
  writeFileSync(join(other, '.proof', 'progress.md'), 'theirs\n');
  g(other, 'add', '-f', '.proof/progress.md');
  g(other, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'of: pictures');
  g(remote, 'fetch', '-q', other, `+HEAD:refs/heads/${b9}`);
  mkdirSync(join(path, '.proof'));
  writeFileSync(join(path, '.proof', 'progress.md'), 'mine\n');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-9#1', 'T-9');
  assert.equal(saved.whole, true);
  assert.equal(g(remote, 'rev-parse', `refs/heads/${b9}`).trim(), saved.head);
});

test('save keeps its own side when the other machine made a file where this run made a folder', async () => {
  const b9 = branchFor('T-9');
  const root = mkdtempSync(join(tmpdir(), 'of-save-dir-'));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), other = join(root, 'other');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'x.txt'), 'one\n');
  g(repo, 'add', '.');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'start');
  g(root, 'init', '-q', '--bare', remote);
  g(repo, 'remote', 'add', 'origin', remote);
  const run = async (cmd, args, o) => {
    if (args.indexOf('push') >= 0) {
      const dir = args[args.indexOf('-C') + 1], ref = args[args.length - 1].split(':')[1];
      return exec('git', ['-C', remote, 'fetch', '-q', dir, `HEAD:${ref}`], o);
    }
    return exec(cmd, args, o);
  };
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', run });
  const path = await wt.open('T-9#1', 'T-9');
  g(remote, 'fetch', '-q', path, `HEAD:refs/heads/${b9}`);
  g(root, 'clone', '-q', remote, other);
  g(other, 'checkout', '-q', b9);
  writeFileSync(join(other, 'd'), 'theirs\n');
  g(other, 'add', 'd');
  g(other, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'of: pictures');
  g(remote, 'fetch', '-q', other, `+HEAD:refs/heads/${b9}`);
  mkdirSync(join(path, 'd'));
  writeFileSync(join(path, 'd', 'e.txt'), 'mine\n');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-9#1', 'T-9');
  assert.equal(saved.whole, true);
  assert.equal(g(remote, 'rev-parse', `refs/heads/${b9}`).trim(), saved.head);
});

test('save keeps its own side when the other machine committed a file its branch held and this run deleted', async () => {
  const b9 = branchFor('T-9');
  const root = mkdtempSync(join(tmpdir(), 'of-save-del-'));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), other = join(root, 'other');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'x.txt'), 'one\n');
  mkdirSync(join(repo, '.proof'));
  writeFileSync(join(repo, '.proof', 'progress.md'), 'base\n');
  g(repo, 'add', '.');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'start');
  g(root, 'init', '-q', '--bare', remote);
  g(repo, 'remote', 'add', 'origin', remote);
  const run = async (cmd, args, o) => {
    if (args.indexOf('push') >= 0) {
      const dir = args[args.indexOf('-C') + 1], ref = args[args.length - 1].split(':')[1];
      return exec('git', ['-C', remote, 'fetch', '-q', dir, `HEAD:${ref}`], o);
    }
    return exec(cmd, args, o);
  };
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', run });
  const path = await wt.open('T-9#1', 'T-9');
  g(remote, 'fetch', '-q', path, `HEAD:refs/heads/${b9}`);
  g(root, 'clone', '-q', remote, other);
  g(other, 'checkout', '-q', b9);
  writeFileSync(join(other, '.proof', 'progress.md'), 'theirs\n');
  g(other, 'add', '-f', '.proof/progress.md');
  g(other, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'of: pictures');
  g(remote, 'fetch', '-q', other, `+HEAD:refs/heads/${b9}`);
  rmSync(join(path, '.proof'), { recursive: true, force: true });
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-9#1', 'T-9');
  assert.equal(saved.whole, true);
  assert.equal(g(remote, 'rev-parse', `refs/heads/${b9}`).trim(), saved.head);
});

test('save sends the branch again when the first push only failed on a fetch of a branch the remote did not hold yet', async () => {
  let n = 0;
  const { wt } = withRemote(async () => { if (n++ === 0) throw new Error("git exited 128: fatal: couldn't find remote ref refs/heads/of/b-new"); });
  const path = await wt.open('T-11#1', 'T-11');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-11#1', 'T-11');
  assert.equal(saved.whole, true);
  assert.equal(n, 2);
});

test('save sends the branch a third time, with no hook, when two pushes failed on a fetch of a missing branch', async () => {
  let n = 0;
  const { wt } = withRemote(async () => { if (n++ < 2) throw new Error("git exited 128: fatal: couldn't find remote ref refs/heads/of/b-new"); });
  const path = await wt.open('T-12#1', 'T-12');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-12#1', 'T-12');
  assert.equal(saved.whole, true);
  assert.equal(n, 3);
});

test('save records a push the guard refuses for a key once as not whole and does not throw, so the sweep never retries it', async () => {
  const { root, wt } = withRemote(async () => { throw Object.assign(new Error('push guard: refused: 1 key found in the new commits of a private repository (a key is never pushed)'), { faultCause: 'push-key-refused' }); });
  g(root, 'init', '-q', '--bare', join(root, 'remote.git'));
  const path = await wt.open('T-7#1', 'T-7');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  const saved = await wt.save('T-7#1', 'T-7');
  assert.equal(saved.whole, false);
  assert.equal(saved.record, true);
  assert.equal(saved.refused, 'push-key-refused');
  assert.match(saved.files.find(f => f.where === 'failed').why, /1 key found/);
  assert.ok(saved.commits.length >= 1, 'the commit stays in the kept folder');
});

test('save records a refused push once when the error names the screen or the guard in its words only, with no fault cause set', async () => {
  for (const [id, words, cause] of [['T-13', 'git exited 1: spillproof pre-push: refused: private-word x26\nerror: failed to push some refs', 'push-screen-refused'], ['T-14', 'git exited 1: push guard: refused: 1 key found in the new commits of a private repository (a key is never pushed)', 'push-key-refused'], ['T-15', "git exited 128: fatal: unable to access 'https://example.invalid/x.git/': The requested URL returned error: 403\nremote: This repository was archived so it is read-only.\nfatal:", 'archived']]) {
    const { wt } = withRemote(async () => { throw new Error(words); });
    const path = await wt.open(`${id}#1`, id);
    writeFileSync(join(path, 'a.txt'), 'work\n');
    const saved = await wt.save(`${id}#1`, id);
    assert.equal(saved.record, true);
    assert.equal(saved.refused, cause);
    assert.equal(saved.whole, false);
  }
});
