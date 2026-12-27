// A stopped run's save pushes only to the run's own branch, and the push guard knows its repository by owner/name, not by address text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from '../adapters/exec.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { repoSlug } from '../src/roots.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

test('a save from a worktree that sits on another branch pushes nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-own-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'start');
  g(repo, 'remote', 'add', 'origin', join(root, 'remote.git'));
  const pushes = [];
  const run = async (cmd, args, o) => {
    if (args.includes('push')) { pushes.push(args); return ''; }
    if (args.includes('ls-remote')) return '';
    return exec(cmd, args, o);
  };
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', run });
  const path = await wt.open('T-9#1', 'T-9');
  g(path, 'checkout', '-q', '-B', 'trunk');
  writeFileSync(join(path, 'a.txt'), 'work\n');
  await assert.rejects(() => wt.save('T-9#1', 'T-9'), /could not be saved/);
  assert.deepEqual(pushes, []);
});

test('one repository has one name in every address form', () => {
  const forms = ['https://github.com/Acme/Widget.git', 'ssh://github.com/acme/widget', 'https://github.com/acme/widget/'];
  for (const f of forms) assert.equal(repoSlug(f), 'acme/widget', f);
  assert.notEqual(repoSlug('https://github.com/acme/other'), 'acme/widget');
  assert.equal(repoSlug(''), null);
});

test('the push hook still guards a second clone whose address is spelled another way', () => {
  const root = mkdtempSync(join(tmpdir(), 'of-hook-'));
  const clone = join(root, 'clone');
  mkdirSync(clone);
  g(clone, 'init', '-q', '-b', 'main');
  const settings = join(root, 'settings.json');
  writeFileSync(settings, JSON.stringify({ remote: 'origin', common: join(root, 'elsewhere'), url: 'https://github.com/acme/widget.git', slug: 'acme/widget', branches: ['of/b-x'] }));
  const hook = fileURLToPath(new URL('../src/agent-push.mjs', import.meta.url));
  const go = url => { try { execFileSync(process.execPath, ['--no-warnings', hook, settings, 'upstream', url], { cwd: clone, input: `HEAD ${'a'.repeat(40)} refs/heads/main ${'0'.repeat(40)}\n`, encoding: 'utf8', stdio: 'pipe' }); return 0; } catch (e) { return e.status; } };
  assert.equal(go('ssh://github.com/acme/widget.git'), 1, 'the other address form is guarded');
  assert.equal(go('https://github.com/acme/unrelated.git'), 0, 'another repository is left alone');
});
