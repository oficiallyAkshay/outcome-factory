// A run on another machine pushes its branch from there: the checkout holds the branch only as refs/remotes/origin/<branch>.
// Replays OSS-5461 (build/push: git exited 128, ambiguous argument refs/heads/<branch>).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { exec } from '../adapters/exec.mjs';

useKernel(createKernel);

function world(t) {
  const root = mkdtempSync(join(tmpdir(), 'of-unread-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'r.git'), work = join(root, 'work');
  const git = (...a) => execFileSync('git', a, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  // The remote takes its branches by a fetch from the checkout, so the test needs no push.
  const put = b => execFileSync('git', ['fetch', '-q', work, `+refs/heads/${b}:refs/heads/${b}`], { cwd: remote });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
  git('config', 'user.email', 'noreply@example.invalid'); git('config', 'user.name', 't');
  git('checkout', '-q', '-b', 'main');
  writeFileSync(join(work, 'a.txt'), 'a'); git('add', 'a.txt'); git('commit', '-q', '-m', 'start'); put('main');
  git('checkout', '-q', '-b', 'of/b-1'); writeFileSync(join(work, 'b.txt'), 'b'); git('add', 'b.txt'); git('commit', '-q', '-m', 'work');
  put('of/b-1'); git('update-ref', 'refs/remotes/origin/of/b-1', 'of/b-1');
  git('checkout', '-q', '--detach'); git('branch', '-q', '-D', 'of/b-1'); // only refs/remotes/origin/of/b-1 is left
  const run = (cmd, args, opts) => (cmd === 'git' ? exec(cmd, args, opts) : Promise.reject(new Error('no gh')));
  return github({ repo: 'o/r', run, cwd: work, base: 'main' });
}

test('a branch held only as a remote ref is read from there', async t => {
  const g = world(t);
  assert.equal(await g.changed({ branch: 'of/b-1' }), true);
  assert.deepEqual(await g.changedFiles({ branch: 'of/b-1' }), ['b.txt']);
  assert.deepEqual(await g.addedFiles({ branch: 'of/b-1' }), ['b.txt']);
});

test('a branch found nowhere ends as branch-unread, not unknown', async t => {
  const g = world(t);
  await assert.rejects(g.changedFiles({ branch: 'of/made-up' }), e => e.faultCause === 'branch-unread' && e.kind === 'refused' && /neither refs\/heads nor refs\/remotes\/origin/.test(e.message));
});

// Replays the stop of a push on another machine (build/push: diff cannot be read, "Needed a single revision"): tip() read refs/heads only.
test('tip reads a branch held only as a remote ref, and names a missing one', async t => {
  const g = world(t);
  assert.match(await g.tip({ branch: 'of/b-1' }), /^[0-9a-f]{40}$/);
  await assert.rejects(g.tip({ branch: 'of/made-up' }), e => e.faultCause === 'branch-unread');
});
