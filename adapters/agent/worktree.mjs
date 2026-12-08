// One git worktree per run, on one branch per ticket (<prefix><ticket>). Open makes the worktree from a fresh fetch of
// the remote's default branch, or reuses it when the run resumes; close removes the worktree and keeps the branch,
// which holds the work while its pull request is open. A retry or a redo is a new run on the same branch, so it
// updates the same pull request instead of opening a second one.
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { exec } from '../exec.mjs';

// A ticket id as a git branch name: only letters, digits, '.', '_' and '-', no '..', no leading or trailing '.'.
export function branchFor(ticket, prefix = 'of/') {
  const s = String(ticket).replace(/[^\w.-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.-]+|[.]+$/g, '').replace(/\.lock$/i, '-lock');
  return `${prefix}${s || 'ticket'}`;
}

// A fetch that fails on the way to the remote is a short fault: the step waits and tries again.
const NETWORK = /could not resolve host|unable to access|connection (refused|reset|timed out)|timed? ?out|early eof|remote end hung up|HTTP 5\d\d|network is unreachable|temporary failure/i;
const kinded = (e, what) => Object.assign(new Error(`${what}: ${String(e?.message ?? e)}`), { kind: NETWORK.test(String(e?.message ?? e)) ? 'transient' : 'fatal' });

export function worktrees({ repo, dir, base, remote = 'origin', prefix = 'of/', run = exec }) {
  const root = resolve(dir ?? join(repo, '.worktrees'));
  const name = id => String(id).replace(/[^\w.-]+/g, '-');
  // A run id is <ticket>#<time>-<n>: the ticket is the part before '#'.
  const ticketOf = id => { const s = String(id), i = s.indexOf('#'); return i >= 0 ? s.slice(0, i) : s; };
  const branch = (id, ticket) => branchFor(ticket ?? ticketOf(id), prefix);
  const git = (...a) => run('git', ['-C', repo, ...a]);
  const ok = p => p.then(() => true, () => false);
  const has = b => ok(git('rev-parse', '--verify', '--quiet', `refs/heads/${b}`));
  // The run a ticket branch was last started for (git config, so no table holds it).
  const owner = async b => String(await git('config', '--get', `branch.${b}.of-run`).catch(() => '')).trim();

  // The ref a new run starts from: the remote's default branch (or `base`), fetched now. With no remote (a local
  // repository) it is `base`, or HEAD.
  async function fresh() {
    if (!(await ok(git('remote', 'get-url', remote)))) return base ?? 'HEAD';
    if (base === 'HEAD') return 'HEAD';
    let head = base;
    if (!head) {
      const sym = await git('ls-remote', '--symref', remote, 'HEAD').catch(e => { throw kinded(e, `cannot read ${remote}'s default branch`); });
      head = String(sym).match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m)?.[1];
      if (!head) throw Object.assign(new Error(`${remote} names no default branch`), { kind: 'fatal' });
    }
    head = head.replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), '');
    await git('fetch', '--quiet', remote, `+refs/heads/${head}:refs/remotes/${remote}/${head}`).catch(e => { throw kinded(e, `cannot fetch ${remote}/${head}`); });
    return `refs/remotes/${remote}/${head}`;
  }

  // Remove any other worktree that still holds the branch (a run that ended without its close): git checks a branch
  // out in one worktree only.
  async function release(b, keep) {
    const blocks = String(await git('worktree', 'list', '--porcelain')).split('\n\n').map(x => x.split('\n'));
    // The first block is the repository's own checkout, which is never removed.
    for (const lines of blocks.slice(1)) {
      const path = lines.find(l => l.startsWith('worktree '))?.slice(9);
      if (path && path !== keep && lines.includes(`branch refs/heads/${b}`)) await git('worktree', 'remove', '--force', path);
    }
  }

  return {
    path: id => join(root, name(id)),
    // The branch a run's work is committed on: the push step pushes this one.
    branch,
    // The branch the run's worktree is on: a worktree made under an older naming keeps its own.
    async branchAt(id, ticket) {
      const path = join(root, name(id));
      if (!existsSync(path)) return branch(id, ticket);
      return String(await run('git', ['-C', path, 'branch', '--show-current'])).trim() || branch(id, ticket);
    },
    // The commit the run's worktree is at.
    head: async id => String(await run('git', ['-C', join(root, name(id)), 'rev-parse', 'HEAD'])).trim(),
    async open(id, ticket) {
      const path = join(root, name(id));
      if (existsSync(path)) return path;
      mkdirSync(root, { recursive: true });
      await git('worktree', 'prune');
      const b = branch(id, ticket);
      // No checkout hooks: a repository's install-on-checkout can hang or be paused, and the agent installs what it needs.
      const add = (...a) => git('-c', 'core.hooksPath=/dev/null', 'worktree', 'add', ...a);
      await release(b, path);
      // The same run (its worktree was removed under it) keeps its commits; a new run starts the branch again from
      // fresh main. The branch's earlier work stays on the remote until the new run pushes over it.
      if (await has(b) && await owner(b) === String(id)) { await add(path, b); return path; }
      const start = await fresh();
      await add('--no-track', '-B', b, path, start);
      await git('config', `branch.${b}.of-run`, String(id));
      return path;
    },
    // done: the run finished, so its pull request merged or it had none. The local branch then goes too, when the
    // remote holds its tip; otherwise (failed, cancelled, paused) it stays for the open pull request and the retry.
    async close(id, { done = false, ticket } = {}) {
      const path = join(root, name(id));
      let b = null;
      if (existsSync(path)) {
        b = String(await run('git', ['-C', path, 'branch', '--show-current']).catch(() => '')).trim() || null;
        await git('worktree', 'remove', '--force', path);
        await git('worktree', 'prune');
      }
      b ??= branch(id, ticket);
      if (done && await has(b) && await owner(b) === String(id) && await ok(git('merge-base', '--is-ancestor', `refs/heads/${b}`, `refs/remotes/${remote}/${b}`)))
        await git('branch', '-D', b);
    },
  };
}
