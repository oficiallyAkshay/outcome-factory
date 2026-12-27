import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { builtins } from '../src/steps.mjs';

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('the design review check finds its base from the configured remote and branch', async () => {
  const d = mkdtempSync(join(tmpdir(), 'of-base-'));
  git(d, 'init', '-q', '-b', 'trunk');
  for (const [k, v] of [['user.email', ['t', 'example.invalid'].join('@')], ['user.name', 'tester']]) git(d, 'config', k, v);
  writeFileSync(join(d, 'a.txt'), 'x'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'one');
  git(d, 'update-ref', 'refs/remotes/upstream/trunk', 'HEAD');
  mkdirSync(join(d, 'web')); writeFileSync(join(d, 'web', 'index.html'), '<p>hi</p>');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'page');
  const { code } = builtins({ agent: { dir: async () => d, remote: 'upstream', base: 'trunk' } });
  assert.equal(await code['design.pageChanged']({ run: 'r', ticket: { id: 'T-1' } }), true);
});
