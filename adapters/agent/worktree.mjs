// One git worktree per run, on branch of/<run>. Open creates it, or reuses it when the run resumes;
// close removes the worktree and keeps the branch, which holds the work.
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { exec } from '../exec.mjs';

export function worktrees({ repo, dir, base = 'HEAD', run = exec }) {
  const root = resolve(dir ?? join(repo, '.worktrees'));
  const name = id => String(id).replace(/[^\w.-]+/g, '-');
  const branch = id => `of/${name(id)}`;
  const git = (...a) => run('git', ['-C', repo, ...a]);
  const has = branch => git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).then(() => true, () => false);
  return {
    path: id => join(root, name(id)),
    // The branch a run's work is committed on: the push step pushes this one.
    branch,
    async open(id) {
      const path = join(root, name(id));
      if (existsSync(path)) return path;
      mkdirSync(root, { recursive: true });
      await git('worktree', 'prune');
      const b = branch(id);
      // No checkout hooks: a repository's install-on-checkout can hang or be paused, and the agent installs what it needs.
      const add = (...a) => git('-c', 'core.hooksPath=/dev/null', 'worktree', 'add', ...a);
      if (await has(b)) await add(path, b);
      else await add('-b', b, path, base);
      return path;
    },
    async close(id) {
      const path = join(root, name(id));
      if (existsSync(path)) await git('worktree', 'remove', '--force', path);
      await git('worktree', 'prune');
    },
  };
}
