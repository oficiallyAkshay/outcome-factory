// A run whose branch starts in old history cannot be pushed to move to another machine. Its worktree goes, its old branches move
// aside and it stays here with no alarm, so its next start is from the remote main (it raised the hand-off alarm for hours).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';

for (const k of Object.keys(process.env)) if (k.startsWith('GIT_CONFIG_')) delete process.env[k];
const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false'];
const sh = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });

test('a hand-off of a branch of old history retires it and stays, instead of failing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-hoh-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), old = join(root, 'old');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'origin/main' });
  const path = await wt.open('T-1#1', 'T-1');
  writeFileSync(join(path, 'w.txt'), 'work\n'); sh(path, 'add', '.'); sh(path, 'commit', '-q', '-m', 'work');
  // The repository is made again from one clean commit.
  sh(root, 'clone', '-q', origin, old);
  sh(old, 'checkout', '-q', '--orphan', 'fresh'); writeFileSync(join(old, 'c.txt'), 'c\n'); sh(old, 'add', '.'); sh(old, 'commit', '-q', '-m', 'fresh');
  sh(old, 'push', '-q', '--force', 'origin', 'fresh:main');
  const git = async (cmd, args, o) => execFileSync(cmd, cmd === 'git' ? [...ID, ...args] : args, { cwd: o?.cwd, encoding: 'utf8' });
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), base: 'origin/main', run: git, git, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, home: root });
  await assert.rejects(agent.handOff({ run: 'T-1#1', ticket: { id: 'T-1' } }), e => e.stays === true && /old history/.test(e.message));
  assert.equal(existsSync(path), false, 'the worktree of the old branch is gone');
  assert.equal(sh(repo, 'for-each-ref', 'refs/old-history').trim().split('\n').filter(Boolean).length > 0, true, 'the old branch moved aside');
});
