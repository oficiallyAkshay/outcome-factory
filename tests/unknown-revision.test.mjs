// A diff of a branch that this checkout holds only as the remote's copy (no refs/heads/<branch>) died as
// "git exited 128: ambiguous argument ... unknown revision" with no cause: the step broke 4 times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github } from '../adapters/github.mjs';
import { exec } from '../adapters/exec.mjs';

const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=none', ...a], { cwd, encoding: 'utf8' });

test('a branch held only on the remote is read from the remote, and a bad revision has its own cause', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-rev-'));
  const origin = join(root, 'origin.git'), work = join(root, 'work'), other = join(root, 'other');
  mkdirSync(work);
  g(work, 'init', '-q', '-b', 'main');
  g(work, 'commit', '-q', '--allow-empty', '-m', 'start');
  g(root, 'clone', '-q', '--bare', work, origin);
  g(root, 'clone', '-q', origin, other);
  g(other, 'checkout', '-q', '-b', 'of/b-1');
  writeFileSync(join(other, 'a.txt'), 'x\n');
  g(other, 'add', 'a.txt');
  g(other, 'commit', '-q', '-m', 'work');
  g(other, 'fetch', '-q', 'origin');
  g(origin, 'fetch', '-q', other, '+refs/heads/of/b-1:refs/heads/of/b-1');
  g(root, 'clone', '-q', origin, join(root, 'fresh'));
  const cwd = join(root, 'fresh');
  const hub = github({ repo: 'o/r', cwd, base: 'main', run: async (cmd, args, o) => (cmd === 'git' ? exec(cmd, args, o) : '{}') });
  assert.deepEqual(await hub.changedFiles({ branch: 'of/b-1' }), ['a.txt']);
  assert.equal(await hub.changed({ branch: 'of/b-1' }), true);
  const e = await exec('git', ['diff', 'refs/heads/none...main'], { cwd }).then(() => null, x => x);
  assert.equal(e.code, 128);
  assert.equal(e.faultCause, 'unknown-revision');
});
