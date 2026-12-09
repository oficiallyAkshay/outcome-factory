// One git worktree per run, on one branch per ticket (<prefix><ticket>). A retry or a redo is a new run on the same
// branch, so it updates the same pull request instead of opening a second one. Close keeps the branch, which holds the
// work while its pull request is open.
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { exec } from '../exec.mjs';
import { isShortFault } from '../../src/error-kind.mjs';
import { DEFAULT_POLICY } from '../../src/policy.mjs';

// A ticket id as a git branch name: only letters, digits, '.', '_' and '-', no '..', no leading or trailing '.'.
export function branchFor(ticket, prefix = 'of/') {
  const s = String(ticket).replace(/[^\w.-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.-]+|[.]+$/g, '').replace(/\.lock$/i, '-lock');
  return `${prefix}${s || 'ticket'}`;
}

// A fetch ends after policy.callTimeout and every other git call after policy.pushTimeout, so a half-open connection
// or a hung volume never holds a run slot for the exec default.
export function worktrees({ repo, dir, base, remote = 'origin', prefix = 'of/', run: runRaw = exec, policy = DEFAULT_POLICY }) {
  const run = (cmd, args, o) => runRaw(cmd, args, { timeout: policy.pushTimeout, ...o });
  const root = resolve(dir ?? join(repo, '.worktrees'));
  const name = id => String(id).replace(/[^\w.-]+/g, '-');
  // A run id is <ticket>#<time>-<n>: the ticket is the part before '#'.
  const ticketOf = id => { const s = String(id), i = s.indexOf('#'); return i >= 0 ? s.slice(0, i) : s; };
  const branch = (id, ticket) => branchFor(ticket ?? ticketOf(id), prefix);
  const git = (...a) => run('git', ['-C', repo, ...a]);
  const net = (...a) => run('git', ['-C', repo, ...a], { timeout: policy.callTimeout });
  const ok = p => p.then(() => true, () => false);
  const has = b => ok(git('rev-parse', '--verify', '--quiet', `refs/heads/${b}`));
  // A killed git leaves its index.lock and a live one holds it for seconds, so a lock older than minAge is dead; open
  // passes 0 because a run has one job at a time and its agent group dies with it.
  async function dropIndexLock(path, minAge) {
    try {
      const lock = join(String(await run('git', ['-C', path, 'rev-parse', '--absolute-git-dir'])).trim(), 'index.lock');
      if (Date.now() - statSync(lock).mtimeMs >= minAge) rmSync(lock);
    } catch { /* no lock, or not a worktree */ }
  }

  // The ref a new run starts from: the remote's default branch (or `base`), fetched now; git resolves the remote's
  // HEAD itself. With no remote (a local repository) it is `base`, or HEAD.
  async function fresh() {
    if (!(await ok(git('remote', 'get-url', remote)))) return base ?? 'HEAD';
    if (base === 'HEAD') return 'HEAD';
    const head = base?.replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), '');
    const into = `refs/remotes/${remote}/${head ?? 'HEAD'}`;
    await net('fetch', '--quiet', remote, `+${head ? `refs/heads/${head}` : 'HEAD'}:${into}`).catch(e => {
      throw Object.assign(new Error(`cannot fetch ${remote}/${head ?? 'HEAD'}: ${e?.message ?? e}`), { kind: isShortFault(e) ? 'transient' : 'fatal' });
    });
    return into;
  }

  // An unfinished run keeps its uncommitted edits as a WIP commit on the ticket branch. A failure must not lose the
  // only copy of the work: the worktree stays and this throws a short fault, so the step or the sweep retries.
  async function commitWip(path) {
    await dropIndexLock(path, 60_000);
    const who = ['user.name=Outcome Factory', 'user.email=noreply@outcome-factory.invalid', 'core.hooksPath=/dev/null', 'commit.gpgsign=false'];
    const wip = (...a) => run('git', ['-C', path, ...who.flatMap(c => ['-c', c]), ...a]);
    try {
      if (!String(await wip('status', '--porcelain')).trim()) return;
      await wip('add', '-A');
      await wip('commit', '-q', '--no-verify', '-m', 'WIP: work of a run that ended before it finished');
    } catch (e) { throw Object.assign(new Error(`the worktree ${path} was kept: its edits could not be saved (${e?.message ?? e})`), { kind: 'transient' }); }
  }

  // Remove any other worktree that still holds the branch (a run that ended without its close): git checks a branch
  // out in one worktree only.
  async function release(b, keep) {
    const blocks = String(await git('worktree', 'list', '--porcelain')).split('\n\n').map(x => x.split('\n'));
    // The first block is the repository's own checkout, which is never removed.
    for (const lines of blocks.slice(1)) {
      const path = lines.find(l => l.startsWith('worktree '))?.slice(9);
      if (path && path !== keep && lines.includes(`branch refs/heads/${b}`)) {
        await commitWip(path);
        await git('worktree', 'remove', '--force', '--force', path);
      }
    }
  }

  return {
    path: id => join(root, name(id)),
    branch,
    // The branch the run's worktree is on, which the agent may have moved.
    async branchAt(id, ticket) {
      const path = join(root, name(id));
      if (!existsSync(path)) return branch(id, ticket);
      return String(await run('git', ['-C', path, 'branch', '--show-current'])).trim() || branch(id, ticket);
    },
    head: async id => String(await run('git', ['-C', join(root, name(id)), 'rev-parse', 'HEAD'])).trim(),
    async open(id, ticket) {
      const path = join(root, name(id));
      const b = branch(id, ticket);
      if (existsSync(path)) {
        await dropIndexLock(path, 0);
        // git keeps a worktree locked as "initializing" until its add ends: an unlock that works means the add was killed.
        if (existsSync(join(path, '.git')) && !(await ok(git('worktree', 'unlock', path)))) return path;
        await git('worktree', 'remove', '--force', '--force', path).catch(() => rmSync(path, { recursive: true, force: true }));
      }
      mkdirSync(root, { recursive: true });
      await ok(git('worktree', 'unlock', path)); // a killed add leaves its admin directory locked, which prune keeps
      await git('worktree', 'prune');
      // No checkout hooks: a repository's install-on-checkout can hang or be paused, and the agent installs what it needs.
      const add = (...a) => git('-c', 'core.hooksPath=/dev/null', 'worktree', 'add', ...a);
      await release(b, path);
      const start = await fresh();
      // A branch that holds work the base lacks (a run that was paused, withdrawn or cut off; its dirty edits were
      // committed as WIP on close) carries on from that tip and takes in fresh main; starting again from main would
      // throw that work away. A conflict with main is left for the agent.
      if (await has(b) && Number(String(await git('rev-list', '--count', `${start}..refs/heads/${b}`).catch(() => '0')).trim()) > 0) {
        await add(path, b);
        await run('git', ['-C', path, 'merge', '--no-edit', '-q', start]).catch(() => run('git', ['-C', path, 'merge', '--abort']).catch(() => {}));
        return path;
      }
      await add('--no-track', '-B', b, path, start);
      return path;
    },
    // done: the run finished, so its pull request merged or it had none. The local branch then goes too, when the
    // remote holds its tip; otherwise (failed, cancelled, paused) it stays for the open pull request and the retry.
    async close(id, { done = false, ticket } = {}) {
      const path = join(root, name(id));
      let b = null;
      if (existsSync(path)) {
        b = String(await run('git', ['-C', path, 'branch', '--show-current']).catch(() => '')).trim() || null;
        if (!done && b) await commitWip(path);
        await git('worktree', 'remove', '--force', '--force', path).catch(() => rmSync(path, { recursive: true, force: true }));
        await git('worktree', 'prune');
      }
      b ??= branch(id, ticket);
      if (done && await has(b) && await ok(git('merge-base', '--is-ancestor', `refs/heads/${b}`, `refs/remotes/${remote}/${b}`)))
        await ok(git('branch', '-D', b)); // git refuses a branch another worktree holds
    },
  };
}

// Generated files whose conflicts settle without a session: a lock file takes main's version and is regenerated
// (run), a changelog keeps both sides' lines (union). Config: adapters.github.generated.
const GENERATED = [
  { name: 'package-lock.json', take: 'main', run: 'npm install --package-lock-only --ignore-scripts' },
  { name: 'pnpm-lock.yaml', take: 'main', run: 'pnpm install --lockfile-only --ignore-scripts' },
  { name: 'yarn.lock', take: 'main', run: 'yarn install --mode update-lockfile' },
  { name: 'CHANGELOG.md', take: 'union' }, { name: 'changelog.md', take: 'union' },
];

// Merges the remote's main into the branch in cwd and pushes it when every conflict is in a generated file; true when
// the branch now holds main. Any other conflict undoes the merge and gives false: the session resolves it.
// branch is the run's own branch: a worktree on any other branch (the agent moved it) is left alone, and only that branch is pushed.
// push(): how the merged branch goes out (the engine passes its screened push); the default is a plain git push of the branch.
export async function settleGenerated({ cwd, branch, generated = GENERATED, remote = 'origin', base, run = exec, push, timeout = DEFAULT_POLICY.pushTimeout }) {
  const git = (...a) => run('git', a, { cwd, timeout });
  if (String(await git('rev-parse', '--abbrev-ref', 'HEAD')).trim() !== branch) return false;
  // The base the run started from (agent.base); not set: the remote's default branch, main only when git cannot say.
  base = String(base ?? await git('symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`).then(s => String(s).trim(), () => 'main')).replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), '');
  await git('fetch', '--quiet', remote, base);
  const merged = await git('merge', '--no-edit', `${remote}/${base}`).then(() => true, () => false);
  if (!merged) {
    const files = String(await git('diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
    const how = f => generated.find(g => g.name === basename(f));
    if (!files.length || !files.every(how)) { await git('merge', '--abort'); return false; }
    for (const f of files) {
      if (how(f).take === 'union') {
        const stage = async n => String(await git('show', `:${n}:${f}`));
        const dir = String(await git('rev-parse', '--absolute-git-dir')).trim();
        const [o, b, t] = ['ours', 'base', 'theirs'].map(n => join(dir, `of-${n}`));
        writeFileSync(o, await stage(2)); writeFileSync(b, await stage(1)); writeFileSync(t, await stage(3));
        writeFileSync(join(cwd, f), String(await git('merge-file', '-p', '--union', o, b, t)));
      } else {
        await git('checkout', '--theirs', '--', f);
        if (how(f).run) await run('sh', ['-c', how(f).run], { cwd, timeout });
      }
      await git('add', '--', f);
    }
    await git('commit', '--no-edit');
  }
  await (push ? push() : git('push', remote, `refs/heads/${branch}`));
  return true;
}
