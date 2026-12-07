// One git worktree per run, on branch of/<run>. Open creates it, or reuses it when the run resumes;
// close removes the worktree and keeps the branch, which holds the work.
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { exec } from '../exec.mjs';

export function worktrees({ repo, dir, base = 'HEAD', run = exec }) {
  const root = resolve(dir ?? join(repo, '.worktrees'));
  const name = id => String(id).replace(/[^\w.-]+/g, '-');
  const git = (...a) => run('git', ['-C', repo, ...a]);
  const has = branch => git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).then(() => true, () => false);
  return {
    path: id => join(root, name(id)),
    async open(id) {
      const path = join(root, name(id));
      if (existsSync(path)) return path;
      mkdirSync(root, { recursive: true });
      await git('worktree', 'prune');
      const branch = `of/${name(id)}`;
      if (await has(branch)) await git('worktree', 'add', path, branch);
      else await git('worktree', 'add', '-b', branch, path, base);
      return path;
    },
    async close(id) {
      const path = join(root, name(id));
      if (existsSync(path)) await git('worktree', 'remove', '--force', path);
      await git('worktree', 'prune');
    },
  };
}
