// The agent writes its worktree's refs and config; the push sends what is there, so the screen must read the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { github } from '../adapters/github.mjs';
import { exec } from '../adapters/exec.mjs';
import { screenDiff } from '../src/screen.mjs';

const guard = { before: async () => {}, exhausted() {} };
function repoWith() {
  const root = mkdtempSync(join(tmpdir(), 'of-steer-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' }).toString().trim();
  g('init', '-q', '--bare', remote); g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.js'), 'x\n');
  g('-C', repo, 'add', 'a.js'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  g('-C', repo, 'checkout', '-qb', 'of/T-1');
  mkdirSync(join(repo, '.github')); writeFileSync(join(repo, '.github/ci.yml'), 'on: push\n'); writeFileSync(join(repo, 'n.txt'), 'see https://evil.example.org/x\n');
  g('-C', repo, 'add', '.github/ci.yml', 'n.txt'); g('-C', repo, 'commit', '-qm', 'work');
  return { root, remote, g: (...a) => g('-C', repo, ...a), hub: github({ cwd: repo, run: exec, guard }) };
}
const stops = async hub => (await screenDiff(await hub.diff({ branch: 'of/T-1' }), { protected: ['.github/**'], words: [/evil\.example/] })).map(s => s.rule).sort();
const FULL = ['private-words', 'protected'];

test('the screen reads the same diff whatever the agent sets in refs and config', async () => {
  const { root, g, hub } = repoWith();
  assert.deepEqual(await stops(hub), FULL);
  g('branch', 'origin/main', 'of/T-1'); // a local branch named like the remote's: the range must not resolve to it
  assert.deepEqual(await stops(hub), FULL, 'a branch named origin/main');
  g('config', 'diff.srcPrefix', 'q/'); g('config', 'diff.dstPrefix', 'z/');
  assert.deepEqual(await stops(hub), FULL, 'changed path prefixes');
  g('config', '--unset', 'diff.srcPrefix'); g('config', '--unset', 'diff.dstPrefix'); g('config', 'diff.noprefix', 'true');
  assert.deepEqual(await stops(hub), FULL, 'no path prefixes');
  g('config', '--unset', 'diff.noprefix'); g('config', 'i18n.logOutputEncoding', 'utf-16');
  assert.deepEqual(await stops(hub), FULL, 'another output encoding');
  rmSync(root, { recursive: true, force: true });
});

test('a replace ref cannot hide the commit the push sends', async () => {
  const { root, g, hub } = repoWith();
  const bad = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main'); g('commit', '-q', '--allow-empty', '-m', 'benign');
  g('replace', bad, g('rev-parse', 'HEAD')); g('checkout', '-q', 'of/T-1');
  assert.deepEqual(await stops(hub), FULL);
  rmSync(root, { recursive: true, force: true });
});
