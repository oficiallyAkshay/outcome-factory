// One git worktree per run, on one branch per ticket (<prefix><ticket>). Open makes the worktree from a fresh fetch of
// the remote's default branch, or reuses it when the run resumes; close removes the worktree and keeps the branch,
// which holds the work while its pull request is open (an unfinished run's dirty edits are committed as WIP first). A retry or a redo is a new run on the same branch, so it
// updates the same pull request instead of opening a second one.
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { exec } from '../exec.mjs';
import { isShortFault, GIT_LOCK_TEXT } from '../../src/error-kind.mjs';
import { DEFAULT_POLICY } from '../../src/policy.mjs';

// A ticket id as a git branch name: only letters, digits, '.', '_' and '-', no '..', no leading or trailing '.'.
export function branchFor(ticket, prefix = 'of/') {
  const s = String(ticket).replace(/[^\w.-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.-]+|[.]+$/g, '').replace(/\.lock$/i, '-lock');
  return `${prefix}${s || 'ticket'}`;
}

// A fetch that fails on the way to the remote is a short fault: the step waits and tries again.
const NETWORK = /timed? ?out|connection reset/i;
const kinded = (e, what) => Object.assign(new Error(`${what}: ${String(e?.message ?? e)}`), { kind: NETWORK.test(String(e?.message ?? e)) || isShortFault(e) ? 'transient' : 'fatal' });

// The lock files a git error names ("Unable to create '/x/index.lock'", "could not lock config file /x/config").
const lockPaths = text => [...String(text).matchAll(/Unable to create '([^']+\.lock)'/g)].map(m => m[1])
  .concat([...String(text).matchAll(/could not lock config file (\S+?):/g)].map(m => `${m[1]}.lock`));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// lockStaleMs: a lock file older than this belongs to a git process that was killed (a live git holds its lock for
// seconds), so it is removed; a younger one is contention, which clears by itself.
// policy: a read of the remote (ls-remote, fetch) ends after policy.callTimeout, every other git call (checkout, worktree add,
// merge, status) after policy.pushTimeout, so a half-open connection or a hung volume never holds a run slot for the exec default.
export function worktrees({ repo, dir, base, remote = 'origin', prefix = 'of/', run: runRaw = exec, lockStaleMs = 60_000, policy = DEFAULT_POLICY }) {
  // A git call that hits a lock tries again a few times with a short jitter (runs of one repo start in the same tick
  // and contend for the same ref and config locks), and first removes a stale lock a killed git left behind.
  const run = async (cmd, args, o) => {
    for (let i = 0; ; i++) {
      try { return await runRaw(cmd, args, { timeout: policy.pushTimeout, ...o }); }
      catch (e) {
        if (cmd !== 'git' || i >= 3 || !GIT_LOCK_TEXT.test(String(e?.message ?? e))) throw e;
        let cleared = false;
        for (const f of lockPaths(e?.message ?? e)) {
          try { if (Date.now() - statSync(f).mtimeMs >= lockStaleMs) { rmSync(f, { force: true }); cleared = true; } } catch { /* gone already */ }
        }
        if (!cleared) await sleep(50 + Math.random() * 150);
      }
    }
  };
  const root = resolve(dir ?? join(repo, '.worktrees'));
  const name = id => String(id).replace(/[^\w.-]+/g, '-');
  // A run id is <ticket>#<time>-<n>: the ticket is the part before '#'.
  const ticketOf = id => { const s = String(id), i = s.indexOf('#'); return i >= 0 ? s.slice(0, i) : s; };
  const branch = (id, ticket) => branchFor(ticket ?? ticketOf(id), prefix);
  const git = (...a) => run('git', ['-C', repo, ...a]);
  const net = (...a) => run('git', ['-C', repo, ...a], { timeout: policy.callTimeout });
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
      const sym = await net('ls-remote', '--symref', remote, 'HEAD').catch(e => { throw kinded(e, `cannot read ${remote}'s default branch`); });
      head = String(sym).match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m)?.[1];
      if (!head) throw Object.assign(new Error(`${remote} names no default branch`), { kind: 'fatal' });
    }
    head = head.replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), '');
    await net('fetch', '--quiet', remote, `+refs/heads/${head}:refs/remotes/${remote}/${head}`).catch(e => { throw kinded(e, `cannot fetch ${remote}/${head}`); });
    return `refs/remotes/${remote}/${head}`;
  }

  // An unfinished run keeps its uncommitted edits: they become a WIP commit on the ticket branch. A failed status or
  // commit must not lose the only copy of the work: the worktree stays and this throws (a short fault, so the step or
  // the sweep retries).
  async function commitWip(path) {
    const wip = (...a) => run('git', ['-C', path, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Outcome Factory', '-c', 'user.email=noreply@outcome-factory.invalid', ...a]);
    let dirty;
    try { dirty = String(await wip('status', '--porcelain')).trim(); }
    catch (e) { throw Object.assign(new Error(`the worktree ${path} was kept: its status could not be read (${e?.message ?? e})`), { kind: 'transient' }); }
    if (dirty) {
      try { await wip('add', '-A'); await wip('commit', '-q', '--no-verify', '-m', 'WIP: work of a run that ended before it finished'); }
      catch (e) { throw Object.assign(new Error(`the worktree ${path} was kept: its edits could not be committed (${e?.message ?? e})`), { kind: 'transient' }); }
    }
  }

  // A `git worktree add` that was killed leaves an admin directory locked as 'initializing', which prune keeps and
  // which makes the next add of the same path fail. Unlock the one for this path, then prune.
  async function unlockInit(path) {
    const blocks = String(await git('worktree', 'list', '--porcelain').catch(() => '')).split('\n\n').map(x => x.split('\n'));
    // git prints real paths, and the folder may be gone: resolve its parent.
    const real = join(realpathSync(resolve(path, '..')), basename(path));
    for (const lines of blocks.slice(1)) {
      if (lines.includes(`worktree ${real}`) && lines.some(l => /^locked\b.*initializing/.test(l))) await git('worktree', 'unlock', path).catch(() => {});
    }
  }

  // Remove any other worktree that still holds the branch (a run that ended without its close): git checks a branch
  // out in one worktree only.
  async function release(b, keep) {
    const blocks = String(await git('worktree', 'list', '--porcelain')).split('\n\n').map(x => x.split('\n'));
    // The first block is the repository's own checkout, which is never removed.
    for (const lines of blocks.slice(1)) {
      const path = lines.find(l => l.startsWith('worktree '))?.slice(9);
      if (path && path !== keep && lines.includes(`branch refs/heads/${b}`)) {
        await commitWip(path); // the old run's edits are kept as a WIP commit, as close() does
        await git('worktree', 'remove', '--force', '--force', path);
      }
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
      const b = branch(id, ticket);
      // Ready only when the add finished (its marker is written last): a kill during the add leaves a half-made tree,
      // which is removed and made again, never reused.
      const ready = async () => String(await git('config', '--get', `branch.${b}.of-ready`).catch(() => '')).trim() === String(id);
      if (existsSync(path)) {
        // A job killed in the middle of the agent's `git add` or `git commit` leaves its index.lock. A run has one job at a
        // time and its agent group dies with it, so no process owns that lock now: it goes before the first git call of the resume.
        try { rmSync(join(String(await run('git', ['-C', path, 'rev-parse', '--absolute-git-dir'])).trim(), 'index.lock'), { force: true }); } catch { /* not a worktree yet: the add below remakes it */ }
        if (await ready()) return path;
        // A worktree made under an older naming sits on its own branch and predates the marker: it stays.
        const at = String(await run('git', ['-C', path, 'branch', '--show-current']).catch(() => '')).trim();
        if (at && at !== b) return path;
        await git('worktree', 'remove', '--force', '--force', path).catch(() => rmSync(path, { recursive: true, force: true }));
      }
      mkdirSync(root, { recursive: true });
      await unlockInit(path);
      await git('config', '--unset-all', `branch.${b}.of-ready`).catch(() => {});
      await git('worktree', 'prune');
      // No checkout hooks: a repository's install-on-checkout can hang or be paused, and the agent installs what it needs.
      const add = async (...a) => { await git('-c', 'core.hooksPath=/dev/null', 'worktree', 'add', ...a); await git('config', `branch.${b}.of-ready`, String(id)); };
      await release(b, path);
      // The same run (its worktree was removed under it) keeps its commits.
      if (await has(b) && await owner(b) === String(id)) { await add(path, b); return path; }
      const start = await fresh();
      // A new run for a ticket whose branch holds work the base lacks (a run that was paused, withdrawn or cut off; its
      // dirty edits were committed as WIP on close) carries on from that tip and takes in fresh main; it does not
      // start again from main, which would throw that work away. A conflict with main is left for the agent.
      if (await has(b) && Number(String(await git('rev-list', '--count', `${start}..refs/heads/${b}`).catch(() => '0')).trim()) > 0) {
        await add(path, b);
        await git('config', `branch.${b}.of-run`, String(id));
        await run('git', ['-C', path, 'merge', '--no-edit', '-q', start]).catch(() => run('git', ['-C', path, 'merge', '--abort']).catch(() => {}));
        return path;
      }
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
        // An unfinished run keeps its uncommitted edits: they become a WIP commit on the ticket branch.
        if (!done && b) {
          await commitWip(path);
        }
        await git('worktree', 'remove', '--force', '--force', path).catch(() => rmSync(path, { recursive: true, force: true }));
        await git('worktree', 'prune');
      }
      b ??= branch(id, ticket);
      if (done && await has(b) && await owner(b) === String(id) && await ok(git('merge-base', '--is-ancestor', `refs/heads/${b}`, `refs/remotes/${remote}/${b}`)))
        await git('branch', '-D', b);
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
  base = String(base ?? await git('symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`).then(s => String(s).trim().replace(new RegExp(`^${remote}/`), ''), () => 'main')).replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), '');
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
