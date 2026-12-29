// A hand-off whose saved commits cannot be folded ends well: the run's worktree goes and another place takes the run, which starts
// again from the remote branch or main. It no longer stays here for a local slot beside free slots of the other places.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { BOARD_WIP } from '../adapters/agent/save-work.mjs';

for (const k of Object.keys(process.env)) if (k.startsWith('GIT_CONFIG_')) delete process.env[k];
const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false'];
const sh = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });

test('a hand-off whose fold of saved commits throws lets another place take the run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-hof-')), origin = join(root, 'origin.git'), repo = join(root, 'repo');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const wt = worktrees({ repo, dir: join(root, 'wt'), base: 'origin/main' });
  const path = await wt.open('T-1#1', 'T-1');
  // The branch is on the remote at an earlier commit, so the saved commit on top of it is not pushed yet and is folded before it goes.
  writeFileSync(join(path, 'v.txt'), 'one\n'); sh(path, 'add', '.'); sh(path, 'commit', '-q', '-m', 'one'); sh(path, 'push', '-q', 'origin', `HEAD:refs/heads/${wt.branch('T-1#1', 'T-1')}`);
  writeFileSync(join(path, 'w.txt'), 'work\n'); sh(path, 'add', '.'); sh(path, 'commit', '-q', '-m', BOARD_WIP);
  // The remote branch reads as absent, so the saved commit counts as not pushed and is folded.
  const git = async (cmd, args, o) => (args.includes('ls-remote') ? '' : execFileSync(cmd, cmd === 'git' ? [...ID, ...args] : args, { cwd: o?.cwd, encoding: 'utf8' }));
  // A word list that is not a pattern makes the screen of the folded commits throw.
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), base: 'origin/main', run: git, git, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, home: root, words: async () => ['('] });
  assert.equal(await agent.handOff({ run: 'T-1#1', ticket: { id: 'T-1' } }), true);
  assert.equal(existsSync(path), false, 'the worktree is gone, so the run starts again');
});
