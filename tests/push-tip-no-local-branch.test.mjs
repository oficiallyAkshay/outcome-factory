// A checkout that holds the run's branch only as the remote's copy (a run on another machine): the push screen reads its tip there
// and never ends in "Needed a single revision".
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

test('the tip of a branch held only as the remote copy is read, and a missing branch still fails', async t => {
  const root = mkdtempSync(join(tmpdir(), 'of-tip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'r.git'), work = join(root, 'work');
  const git = (...a) => execFileSync('git', a, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
  git('config', 'user.email', 'noreply@example.invalid'); git('config', 'user.name', 't');
  git('checkout', '-q', '-b', 'main');
  writeFileSync(join(work, 'a.txt'), 'a'); git('add', 'a.txt'); git('commit', '-q', '-m', 'start'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'of/b-1'); writeFileSync(join(work, 'b.txt'), 'b'); git('add', 'b.txt'); git('commit', '-q', '-m', 'work');
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/of/b-1', 'HEAD');
  git('checkout', '-q', '--detach'); git('branch', '-q', '-D', 'of/b-1'); // only origin/of/b-1 is left
  const g = github({ slug: 'o/r', cwd: work, run: exec });
  assert.equal(await g.tip({ branch: 'of/b-1' }), head);
  await assert.rejects(g.tip({ branch: 'of/none' }), /branch-unread|neither refs\/heads/);
  // The remote holds a branch this checkout never fetched: the tip is fetched and read.
  git('remote', 'set-url', 'origin', remote);
  git('checkout', '-q', '-b', 'of/b-2', head); git('push', '-q', '--no-verify', 'origin', 'of/b-2'); git('checkout', '-q', '--detach'); git('branch', '-q', '-D', 'of/b-2');
  assert.equal(await g.tip({ branch: 'of/b-2' }), head);
});
