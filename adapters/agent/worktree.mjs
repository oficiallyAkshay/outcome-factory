// One git worktree per run, on one branch per ticket (<prefix><ticket>). A retry or a redo is a new run on the same
// branch, so it updates the same pull request instead of opening a second one. Close keeps the branch, which holds the
// work while its pull request is open.
import { write } from '../../src/github-write.mjs';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { saveWork, dropKept, MIN_GONE } from './save-work.mjs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { exec } from '../exec.mjs';
import { isShortFault, isPrPace } from '../../src/error-kind.mjs';
import { DEFAULT_POLICY } from '../../src/policy.mjs';
import { RUN_FOLDERS } from '../../src/documents.mjs';
import { retireOldHistory } from '../../src/roots.mjs';

export const BOARD_NAME = 'Outcome Factory', BOARD_EMAIL = 'noreply@outcome-factory.invalid';

// A ticket id as a git branch name: only letters, digits, '.', '_' and '-', no '..', no leading or trailing '.'.
// A push to the remote takes its turn from the limiter (src/github-write.mjs); `push` of the GitHub adapter does it already.
// A push the screen or the key guard refused, named by the cause the exec sets or, when the error came through a runner that sets none, by the
// guard's own words (live, 2026-12-26: such a save was thrown and retried for hours, an alarm raised at each try).
const refusalOf = e => {
  if (['push-screen-refused', 'push-key-refused'].includes(e?.faultCause)) return e.faultCause;
  const said = `${e?.message ?? ''}\n${e?.err ?? ''}\n${e?.out ?? ''}`;
  if (/(?:^|\n|exited \d+: )spillproof pre-push: refused:/.test(said)) return 'push-screen-refused';
  return /(?:^|\n|exited \d+: )push guard: refused: \d+ keys? found/.test(said) ? 'push-key-refused' : null;
};
const pushed = (limiter, key, fn) => write(limiter, 'git.push', `push:${key}`, fn);

// A branch named for its ticket (a review branch, or an engine branch made before the name left the ticket id out).
export function ticketBranch(ticket, prefix = 'of/') {
  const s = String(ticket).replace(/[^\w.-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.-]+|[.]+$/g, '').replace(/\.lock$/i, '-lock');
  return `${prefix}${s || 'ticket'}`;
}

// The engine's branch of a ticket: the prefix and a short digest of the id, so no ticket number shows in a branch or a pull request.
// The engine's record of its pull requests (src/pull-record.mjs) maps the branch back to the ticket. The same id is the same branch every time.
export function branchFor(ticket, prefix = 'of/') {
  return `${prefix}b-${createHash('sha256').update(String(ticket)).digest('hex').slice(0, 12)}`;
}

// A fetch ends after policy.callTimeout and every other git call after policy.pushTimeout, so a half-open connection
// or a hung volume never holds a run slot for the exec default.
// linear: async () => true where the repository allows only rebase merges: a branch that carries on takes in fresh main by a rebase,
// never a merge commit GitHub would refuse to rebase-merge.
export function worktrees({ repo, dir, base, remote = 'origin', prefix = 'of/', run: runRaw = exec, policy = DEFAULT_POLICY, linear = async () => false, ownRootBranches, words, copy, limiter }) {
  const run = (cmd, args, o) => runRaw(cmd, args, { timeout: policy.pushTimeout, ...o });
  const root = resolve(dir ?? join(repo, '.worktrees'));
  const infos = new Map();
  const name = id => String(id).replace(/[^\w.-]+/g, '-');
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

  // A build commits as the board, never as the person whose machine it runs on (the outbound screen stops a commit that carries his
  // name): the worktree's own git identity is neutral. extensions.worktreeConfig keeps it out of the repository's shared config.
  async function identify(path) {
    await git('config', 'extensions.worktreeConfig', 'true');
    await run('git', ['-C', path, 'config', '--worktree', 'user.name', BOARD_NAME]);
    await run('git', ['-C', path, 'config', '--worktree', 'user.email', BOARD_EMAIL]);
    // A bare clone's config says core.bare=true, which every worktree inherits: git then refuses status, add and commit there with
    // "fatal: this operation must be run in a work tree". The worktree's own config says it is one.
    await workTree(path);
    await ignoreOwn(path);
  }

  async function workTree(path) {
    if (String(await git('rev-parse', '--is-bare-repository')).trim() === 'true') await run('git', ['-C', path, 'config', '--worktree', 'core.bare', 'false']);
  }

  // A run's own notes (.proof/) and its reports for the owner (.report/) are never committed, in any repository: the worktree's own
  // excludes file ignores them, so `git add .` passes them by and no repository has to change. It keeps the person's global ignores.
  async function ignoreOwn(path) {
    const own = join(resolve(path, String(await run('git', ['-C', path, 'rev-parse', '--absolute-git-dir'])).trim()), 'of-exclude');
    const set = String(await run('git', ['-C', path, 'config', '--global', '--path', 'core.excludesFile']).catch(() => '')).trim();
    let theirs = '';
    try { theirs = readFileSync(set || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'ignore'), 'utf8'); } catch {}
    writeFileSync(own, `${theirs}${theirs && !theirs.endsWith('\n') ? '\n' : ''}${RUN_FOLDERS.map(f => `/${f}/\n`).join('')}`);
    await run('git', ['-C', path, 'config', '--worktree', 'core.excludesFile', own]);
  }

  // A run that ends short of done is saved whole (./save-work.mjs): its edits as a WIP commit on the ticket branch, everything the commit
  // may not hold (.proof, .report, ignored files, files the screen stops) in the folder kept for the ticket, each file read back. A save
  // that is not whole keeps the worktree: this throws a short fault, so the step or the sweep tries again. Returns the save's result.
  const keptFor = (id, ticket) => join(dirname(root), 'kept', name(ticket ?? ticketOf(id)), name(id));
  async function commitWip(path, id, ticket) {
    await dropIndexLock(path, 60_000);
    // A worktree made before the bare-clone repair, and never reopened, still inherits core.bare=true: every save there died with "this operation must be run in a work tree".
    await run('git', ['-C', path, 'config', 'extensions.worktreeConfig', 'true']).catch(() => {});
    await workTree(path).catch(() => {});
    const who = [`user.name=${BOARD_NAME}`, `user.email=${BOARD_EMAIL}`, 'commit.gpgsign=false'];
    const wip = (...a) => run('git', ['-C', path, ...who.flatMap(c => ['-c', c]), ...a]);
    let made;
    try {
      let started = 0; try { started = statSync(join(path, '.git')).mtimeMs; } catch {}
      made = await saveWork({ path, git: wip, words, copy, started, kept: keptFor(id ?? basename(path), ticket) });
    } catch (e) { throw Object.assign(new Error(`the worktree ${path} was kept: its edits could not be saved (${e?.message ?? e})`), { kind: 'transient' }); }
    // The saved head goes to the run's own branch before the save counts as whole, so a whole entry's branch holds the edit. A
    // repository with no remote has no branch to push to. A branch that moved apart is not forced: the save is not whole and is tried again.
    const at = String(await run('git', ['-C', path, 'branch', '--show-current']).catch(() => '')).trim();
    if (at && made.commits.length && await ok(run('git', ['-C', path, 'remote', 'get-url', remote]))) {
      const send = (...extra) => pushed(limiter, `${path}:${at}`, () => run('git', ['-C', path, 'push', '-q', ...extra, remote, `HEAD:refs/heads/${at}`], { timeout: policy.pushTimeout }));
      // The engine's own pace is a turn to wait for, never a refused push: the save is tried again at its time, with no alarm.
      let paced = null, refused = null;
      const say = e => { if (isPrPace(e)) paced = e; const why = refusalOf(e); if (why) refused = { faultCause: why }; return String(e?.message ?? e).slice(0, 200); };
      let sent = await send().then(() => null, say);
      // A push that answers "couldn't find remote ref" ran a fetch of a branch the remote does not hold yet (a hook or a helper of the push, racing the
      // branch's first creation): it is tried twice more, the second time with no hook, before the branch is taken for moved apart.
      for (const extra of [[], ['--no-verify']]) if (sent && !paced && /couldn't find remote ref/.test(sent)) sent = await send(...extra).then(() => null, say);
      // A branch the other machine moved on (its own saved commit, its work) refuses the push for good: take its tip in, with a plain merge
      // (never a force; a conflict is left as it was and stays a failed save), then push again.
      if (sent) {
        const tip = `refs/remotes/${remote}/${at}`;
        sent = await (async () => {
          if (paced) throw paced;
          // A branch the remote does not hold yet has nothing to take in: the push's own answer is the cause, never the fetch's.
          const first = sent;
          try { await run('git', ['-C', path, 'fetch', '-q', remote, `+refs/heads/${at}:${tip}`]); }
          catch (e) { throw /couldn't find remote ref/.test(String(e?.message ?? e)) ? new Error(first) : e; }
          if (!(await ok(run('git', ['-C', path, 'merge-base', '--is-ancestor', 'HEAD', tip])))) {
            // Both sides edited the same lines: this run's saved work wins them (-X ours), and the other side's commits stay in the history.
            try { await wip('merge', '-q', '--no-edit', tip); } catch { await ok(wip('merge', '--abort')); try { await wip('merge', '-q', '--no-edit', '-X', 'ours', tip); } catch (e) { if (!(await ownSide(wip, path))) { await ok(wip('merge', '--abort')); await wip('merge', '-q', '--no-edit', '-s', 'ours', tip).catch(async () => { await ok(wip('merge', '--abort')); throw e; }); } } }
            made.head = String(await run('git', ['-C', path, 'rev-parse', 'HEAD'])).trim();
            made.commits = [made.head, ...made.commits];
          }
          await send();
        })().then(() => null, say);
      }
      if (paced) throw Object.assign(new Error(String(paced.message ?? paced)), { kind: 'transient', ...(paced.retryAt && { retryAt: paced.retryAt }) });
      if (sent) { made.whole = false; made.files.push({ path: `branch ${at}`, where: 'failed', why: `push refused: ${sent}` }); }
      // A push the screen or the key guard refused is refused again on every try: the commits stay in the kept folder and the stop is
      // recorded once as not whole (`record`), so the sweep neither retries it nor raises the same alarm for each retry.
      if (sent && refused) { made.record = true; made.refused = refused.faultCause; return made; }
    }
    if (!made.whole) throw Object.assign(new Error(`the worktree ${path} was kept: ${made.files.filter(f => f.where === 'failed').map(f => f.path).join(', ')} could not be saved (${made.files.filter(f => f.where === 'failed' && f.why).map(f => f.why).join('; ').slice(0, 300)})`), { kind: 'transient', saved: made });
    return made;
  }

  // A worktree kept from before the engine branch left the ticket id sits on of/<ticket>: the step then ended "worktree is on a branch
  // other than its own" on every retry. The old branch becomes the own branch (renamed), or is merged into it when that exists too.
  async function ownBranch(path, b, ticket) {
    const at = String(await run('git', ['-C', path, 'branch', '--show-current'])).trim();
    if (!at || at === b || at !== ticketBranch(ticket ?? ticketOf(basename(path)), prefix)) return;
    if (!(await has(b))) { await run('git', ['-C', path, 'branch', '-m', at, b]); return; }
    await run('git', ['-C', path, 'checkout', '-q', b]);
    const who = ['-c', `user.name=${BOARD_NAME}`, '-c', `user.email=${BOARD_EMAIL}`, '-c', 'commit.gpgsign=false'];
    try { await run('git', ['-C', path, ...who, 'merge', '-q', '--no-edit', at]); } catch { await ok(run('git', ['-C', path, 'merge', '--abort'])); }
  }

  // -X ours settles only clashing lines. A file one side deleted and the other edited (a run's own notes the other machine committed)
  // still stops the merge: take this run's side of each (its file, or its deletion) and finish the merge. False: something else is left,
  // and the caller records the other side's commits as merged with this run's tree (-s ours), so no conflict keeps a save open for good.
  async function ownSide(wip, path) {
    const left = String(await run('git', ['-C', path, 'diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    if (!left.length) return false;
    try {
      for (const f of left) {
        if (await ok(run('git', ['-C', path, 'cat-file', '-e', `HEAD:${f}`]))) { await wip('checkout', '--ours', '--', f); await wip('add', '--', f); }
        else await wip('rm', '-q', '-f', '--', f);
      }
      await wip('commit', '-q', '--no-edit');
      return true;
    } catch { return false; }
  }

  async function release(b, keep) {
    const blocks = String(await git('worktree', 'list', '--porcelain')).split('\n\n').map(x => x.split('\n'));
    // The first block is the repository's own checkout, which is never removed.
    for (const lines of blocks.slice(1)) {
      const path = lines.find(l => l.startsWith('worktree '))?.slice(9);
      if (path && path !== keep && lines.includes(`branch refs/heads/${b}`)) {
        await commitWip(path, basename(path));
        await git('worktree', 'remove', '--force', '--force', path);
      }
    }
  }

  return {
    path: id => join(root, name(id)),
    branch,
    async branchAt(id, ticket) {
      const path = join(root, name(id));
      if (!existsSync(path)) return branch(id, ticket);
      return String(await run('git', ['-C', path, 'branch', '--show-current'])).trim() || branch(id, ticket);
    },
    // An agent that checked out the ticket's own branch name (of/<ticket id>) holds its commits there: the run's branch takes them,
    // and the worktree goes back to it. The run's branch commits the agent's branch lacks (a resumed run, a branch re-made from the base)
    // join it by a merge, never a force; a conflict keeps the agent's side of the hunk. Returns true when moved.
    async adopt(id, ticket) {
      const path = join(root, name(id)), own = branch(id, ticket), at = await this.branchAt(id, ticket);
      if (at === own || !ticket || at !== `of/${ticket}`) return false;
      const tip = String(await run('git', ['-C', path, 'rev-parse', '-q', '--verify', `refs/heads/${own}`]).catch(() => '')).trim();
      if (tip && !(await ok(run('git', ['-C', path, 'merge-base', '--is-ancestor', tip, 'HEAD'])))) {
        const merge = (...x) => run('git', ['-C', path, '-c', 'user.name=Outcome Factory', '-c', 'user.email=noreply@outcome-factory.invalid', 'merge', '-q', '--no-edit', ...x, tip]);
        // A merge that conflicts keeps the agent's side of each conflicting hunk: its work is the newer, and the run branch's commits still join the history.
        try { await merge(); }
        catch {
          await ok(run('git', ['-C', path, 'merge', '--abort']));
          try { await merge('-X', 'ours'); } catch { await ok(run('git', ['-C', path, 'merge', '--abort'])); return false; }
        }
      }
      await run('git', ['-C', path, 'checkout', '-q', '-B', own]);
      return true;
    },
    head: async id => String(await run('git', ['-C', join(root, name(id)), 'rev-parse', 'HEAD'])).trim(),
    // An agent that went on from the branch an older engine named for the ticket (<prefix><ticket>) moves its commits to the run's own branch:
    // the work is the run's, only the name is old. Any other branch is left as it is. Returns whether the worktree moved.
    async adoptLegacy(id, ticket) {
      const path = join(root, name(id));
      if (!existsSync(path) || !ticket) return false;
      const at = String(await run('git', ['-C', path, 'branch', '--show-current']).catch(() => '')).trim();
      if (!at || at !== ticketBranch(ticket, prefix) || at === branch(id, ticket)) return false;
      await release(branch(id, ticket), path);
      await run('git', ['-C', path, 'checkout', '-q', '-B', branch(id, ticket)]);
      return true;
    },
    // The run's uncommitted edits become one commit on its branch (a run that moves to another machine takes only commits).
    async save(id, ticket) { const path = join(root, name(id)); return existsSync(path) ? commitWip(path, id, ticket) : null; },
    dropKept(ticket) { dropKept(join(dirname(root), 'kept', name(ticket))); },
    // What the last open of a run did, for the handover of its prompt (./resume.mjs): { head, brought, conflicts, parted, reachedMain, rewritten }.
    resumed: id => infos.get(name(id)) ?? null,
    ancestor: async (id, a, z) => ok(run('git', ['-C', join(root, name(id)), 'merge-base', '--is-ancestor', a, z])),
    // saved: the newest `saved` entry of the ticket (its head, to find the side that holds the newest saved commit).
    async open(id, ticket, note, saved = null) {
      const path = join(root, name(id));
      const b = branch(id, ticket);
      const info = { head: null, brought: [], conflicts: [], parted: [], reachedMain: false, rewritten: null, dropped: [] };
      infos.set(name(id), info);
      if (existsSync(path)) {
        await dropIndexLock(path, 0);
        // git keeps a worktree locked as "initializing" until its add ends: an unlock that works means the add was killed.
        // A worktree kept from before the bare-clone repair gets it too: it is reused as it is, and git would refuse status there.
        if (existsSync(join(path, '.git')) && !(await ok(git('worktree', 'unlock', path)))) { await workTree(path).catch(() => {}); await ownBranch(path, b, ticket).catch(() => {}); info.head = String(await run('git', ['-C', path, 'rev-parse', 'HEAD']).catch(() => '')).trim() || null; return path; }
        await git('worktree', 'remove', '--force', '--force', path).catch(() => rmSync(path, { recursive: true, force: true }));
      }
      mkdirSync(root, { recursive: true });
      await ok(git('worktree', 'unlock', path)); // a killed add leaves its admin directory locked, which prune keeps
      await git('worktree', 'prune');
      await release(b, path);
      const start = await fresh();
      // Branches of an older history of the repository (it was made again from one clean commit) leave refs/heads and refs/remotes, so
      // the run starts from the remote main (src/roots.mjs). Only a clone with a base to compare with: a local repository has none.
      if (start.startsWith('refs/remotes/')) {
        const moved = await retireOldHistory(git, { main: start, own: ownRootBranches });
        if (moved.length) await note?.(moved);
      }
      // A branch that holds work the base lacks (a run that was paused, withdrawn or cut off; its dirty edits were
      // committed as WIP on close) carries on from that tip and takes in fresh main; starting again from main would
      // throw that work away. A conflict with main is left for the agent. Commits whose change the base already holds are no
      // work of the branch (a branch cut before the base's history was rewritten carries old copies of its commits): a branch
      // with only those starts again from the base.
      const own = async () => {
        if (!String(await git('cherry', start, `refs/heads/${b}`).catch(() => '+')).split('\n').some(l => l.startsWith('+'))) return false;
        // A branch whose merge with the base changes nothing (the base took its work as one squashed commit with other changes) holds no work either.
        const merged = String(await git('merge-tree', '--write-tree', start, `refs/heads/${b}`).catch(() => '')).split('\n')[0].trim();
        if (!merged || merged !== String(await git('rev-parse', `${start}^{tree}`).catch(() => '')).trim()) return true;
        // Commits that change nothing themselves (a saved marker) are the branch's own work: only a branch with changes the base took holds none.
        const fork = String(await git('merge-base', start, `refs/heads/${b}`).catch(() => '')).trim();
        return !!fork && await ok(git('diff', '--quiet', fork, `refs/heads/${b}`));
      };
      // The branch on the remote is read too: a job on another machine may have pushed work after its run was cancelled. A remote that
      // cannot be read is a passing fault: the step waits and tries again, it never starts from main.
      const anc = (a, z) => ok(git('merge-base', '--is-ancestor', a, z));
      const sha = async r => String(await git('rev-parse', '--verify', '-q', `${r}^{commit}`).catch(() => '')).trim() || null;
      let theirs = null;
      if (await ok(git('remote', 'get-url', remote))) {
        const read = e => Object.assign(new Error(`cannot read ${remote}/${b}: ${String(e?.message ?? e).slice(0, 200)}`), { kind: isShortFault(e) ? 'transient' : 'fatal' });
        const tip = String(await net('ls-remote', remote, `refs/heads/${b}`).catch(e => { throw read(e); })).split(/\s/)[0];
        if (tip) {
          await net('fetch', '--quiet', remote, `+refs/heads/${b}:refs/remotes/${remote}/${b}`).catch(e => { throw read(e); });
          theirs = await sha(`refs/remotes/${remote}/${b}`);
        }
      }
      // A branch an older engine named for its ticket (<prefix><ticket>) carries its work over to the new name once, when the new name holds nothing.
      if (!theirs && !(await has(b)) && ticket) {
        const old = ticketBranch(ticket, prefix);
        let tip = null;
        if (await ok(git('remote', 'get-url', remote))) {
          const t = String(await net('ls-remote', remote, `refs/heads/${old}`).catch(() => '')).split(/\s/)[0];
          if (t) { await net('fetch', '--quiet', remote, `+refs/heads/${old}:refs/remotes/${remote}/${old}`).catch(() => {}); tip = await sha(`refs/remotes/${remote}/${old}`); }
        }
        tip ??= await has(old) ? await sha(`refs/heads/${old}`) : null;
        if (tip) await git('update-ref', `refs/heads/${b}`, tip);
      }
      let mine = await has(b) ? await sha(`refs/heads/${b}`) : null;
      if (theirs && mine && theirs !== mine && !(await anc(mine, theirs)) && !(await anc(theirs, mine))) {
        // Both sides hold work: the side that holds the newest saved commit goes on, else the newer one. The other is kept in refs/parted/.
        const holds = saved?.head ? [await anc(saved.head, mine), await anc(saved.head, theirs)] : [false, false];
        const time = async c => Number(String(await git('log', '-1', '--format=%ct', c)).trim());
        const keepMine = holds[0] !== holds[1] ? holds[0] : await time(mine) >= await time(theirs);
        const other = keepMine ? theirs : mine;
        await git('update-ref', `refs/parted/${b}/${other.slice(0, 12)}`, other);
        info.parted.push(`refs/parted/${b}/${other.slice(0, 12)}`);
        if (!keepMine) { await git('update-ref', `refs/heads/${b}`, theirs); mine = theirs; }
      } else if (theirs && mine !== theirs && (!mine || await anc(mine, theirs))) { await git('update-ref', `refs/heads/${b}`, theirs); mine = theirs; }
      // A saved commit that is on neither side (nor in main) is lost work: one alarm names it, and the run does not start.
      if (saved?.head && !(await Promise.all([mine, theirs, start].filter(Boolean).map(side => anc(saved.head, side)))).some(Boolean)) {
        throw Object.assign(new Error(`the saved commit ${String(saved.head).slice(0, 12)} of ${ticket ?? id} is on neither the local branch nor ${remote}/${b}, so the run does not start`), { kind: 'fatal', missingSaved: String(saved.head), faultCause: 'saved-commit-missing' });
      }
      // A commit at the tip that only deletes most of the files of its parent is a save of a half removed folder, never work: it is dropped.
      for (let n = 0; n < 5 && mine; n++) {
        const parent = String(await git('rev-parse', '-q', '--verify', `${mine}^`).catch(() => '')).trim();
        if (!parent || await anc(mine, start)) break;
        const diff = String(await git('diff-tree', '-r', '--no-renames', '--name-status', '-z', parent, mine).catch(() => '')).split('\0').filter(Boolean);
        const gone = diff.filter((x, i) => i % 2 === 0 && x === 'D').length;
        const total = String(await git('ls-tree', '-r', '--name-only', '-z', parent).catch(() => '')).split('\0').filter(Boolean).length;
        if (!(diff.length / 2 === gone && gone >= MIN_GONE && gone * 2 > total)) break;
        info.dropped.push({ commit: mine, why: `a saved commit that only deleted ${gone} of ${total} files was dropped` });
        await git('update-ref', `refs/heads/${b}`, parent);
        mine = parent;
      }
      if (await has(b) && Number(String(await git('rev-list', '--count', `${start}..refs/heads/${b}`).catch(() => '0')).trim()) > 0 && await own()) {
        await git('worktree', 'add', path, b);
        await identify(path);
        info.head = String(await run('git', ['-C', path, 'rev-parse', 'HEAD'])).trim();
        info.brought = String(await git('log', '--format=%s', '-n', '20', `${info.head}..${start}`).catch(() => '')).split('\n').filter(Boolean);
        const was = String(await git('rev-list', '--reverse', `${start}..${info.head}`).catch(() => '')).split('\n').filter(Boolean);
        const how = await linear().catch(() => false) ? 'rebase' : 'merge';
        await run('git', ['-C', path, how, ...(how === 'merge' ? ['--no-edit'] : []), '-q', start]).catch(async () => {
          info.conflicts = String(await run('git', ['-C', path, 'diff', '--name-only', '--diff-filter=U']).catch(() => '')).split('\n').filter(Boolean);
          await run('git', ['-C', path, how, '--abort']).catch(() => {});
        });
        if (how === 'rebase' && !info.conflicts.length) {
          const now = String(await run('git', ['-C', path, 'rev-list', '--reverse', `${start}..HEAD`]).catch(() => '')).split('\n').filter(Boolean);
          if (now.join() !== was.join()) info.rewritten = { from: was, to: now };
        }
        return path;
      }
      if (await has(b)) info.reachedMain = true;
      await git('worktree', 'add', '--no-track', '-B', b, path, start);
      await identify(path);
      info.head = String(await run('git', ['-C', path, 'rev-parse', 'HEAD']).catch(() => '')).trim() || null;
      return path;
    },
    // Every local and remote-tracking branch of the old history moves out of refs/heads and refs/remotes (src/roots.mjs). Returns the names.
    async retire() { const main = await fresh(); return main.startsWith('refs/remotes/') ? retireOldHistory(git, { main, own: ownRootBranches }) : []; },
    // done: the run finished, so its pull request merged or it had none. The local branch then goes too, when the
    // remote holds its tip; otherwise (failed, cancelled, paused) it stays for the open pull request and the retry.
    async close(id, { done = false, ticket } = {}) {
      const path = join(root, name(id));
      let b = null, saved = null;
      if (existsSync(path)) {
        b = String(await run('git', ['-C', path, 'branch', '--show-current']).catch(() => '')).trim() || null;
        if (!done && b) saved = await commitWip(path, id, ticket);
        await git('worktree', 'remove', '--force', '--force', path).catch(() => rmSync(path, { recursive: true, force: true }));
        await git('worktree', 'prune');
      }
      b ??= branch(id, ticket);
      if (done && await has(b) && await ok(git('merge-base', '--is-ancestor', `refs/heads/${b}`, `refs/remotes/${remote}/${b}`)))
        await ok(git('branch', '-D', b)); // git refuses a branch another worktree holds
      return saved;
    },
  };
}

// A branch that holds a merge commit in a repository that takes only rebase merges, made one commit on the newest main by the engine
// itself: the tree of `head` (the head the pull request's checks read), the newest main as its only parent, `title` as its message and
// the author of `head`. Pushed with `head` as the lease, so a branch that moved since the check is never overwritten (the push is
// refused). When main moved again, it is merged in first; a conflict there is the build's, and the branch is left as it was (false).
// Returns { same }: whether the new commit has the tree of `head`, or false when the engine cannot do it.
export async function commitOnMain({ cwd, branch, head, title, remote = 'origin', base, run = exec, push, timeout = DEFAULT_POLICY.pushTimeout, limiter }) {
  const git = (...a) => run('git', a, { cwd, timeout });
  const out = async (...a) => String(await git(...a)).trim();
  const sure = p => p.then(() => true, () => false);
  if (!head || await out('rev-parse', '--abbrev-ref', 'HEAD') !== branch || await out('rev-parse', 'HEAD') !== head) return false;
  base = String(base ?? await git('symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`).then(s => String(s).trim(), () => 'main')).replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), '');
  await git('fetch', '--quiet', remote, base);
  const main = `refs/remotes/${remote}/${base}`;
  if (await out('status', '--porcelain')) return false;
  // The remote branch must still be the head that was checked.
  const there = (await out('ls-remote', remote, `refs/heads/${branch}`)).split(/\s+/)[0];
  if (there !== head) return false;
  if (!(await sure(git('merge-base', '--is-ancestor', main, head)))) {
    if (!(await sure(git('merge', '--no-edit', main)))) { await sure(git('merge', '--abort')); return false; }
  }
  const tree = await out('rev-parse', 'HEAD^{tree}'), same = tree === await out('rev-parse', `${head}^{tree}`);
  const who = (await out('log', '-1', '--format=%an%n%ae', head)).split('\n');
  const subject = String(title ?? '').trim() || await out('log', '-1', '--format=%s', head);
  // The identity goes by the environment, which outranks the config and any stray GIT_AUTHOR_* or GIT_COMMITTER_* value of the process.
  const env = { GIT_AUTHOR_NAME: who[0], GIT_AUTHOR_EMAIL: who[1], GIT_COMMITTER_NAME: who[0], GIT_COMMITTER_EMAIL: who[1] };
  const made = String(await run('git', ['commit-tree', tree, '-p', main, '-m', subject], { cwd, timeout, env })).trim();
  await git('reset', '--hard', '--quiet', made);
  try { await (push ? push({ lease: head }) : pushed(limiter, `${branch}:${head}`, () => git('push', `--force-with-lease=refs/heads/${branch}:${head}`, remote, `HEAD:refs/heads/${branch}`))); }
  catch (e) { await sure(git('reset', '--hard', '--quiet', head)); throw e; } // the branch stays as it was checked
  return { same };
}

// Generated files whose conflicts settle without a session: a lock file takes main's version and is regenerated
// (run), a changelog keeps both sides' lines (union). Config: adapters.github.generated.
const GENERATED = [
  { name: 'package-lock.json', take: 'main', run: 'npm install --package-lock-only --ignore-scripts' },
  { name: 'pnpm-lock.yaml', take: 'main', run: 'pnpm install --lockfile-only --ignore-scripts' },
  { name: 'yarn.lock', take: 'main', run: 'yarn install --mode update-lockfile' },
  { name: 'CHANGELOG.md', take: 'union' }, { name: 'changelog.md', take: 'union' },
];

// Brings the branch in cwd up to the remote's main and pushes it when every conflict is in a generated file; true when the branch now
// holds main. Any other conflict undoes the update and gives false: the session resolves it. Only `branch` (the run's own) is pushed,
// through push() (the engine passes its screened push); a worktree on any other branch is left alone.
// rebase: the repository allows only rebase merges, where a merge commit makes the pull request one GitHub cannot merge. The branch's
// commits are then replayed on main (a merge commit already on it drops out), and the push leases the remote head read before.
// Otherwise main is merged in, as a merge commit; merged(commit) is told of each merge commit the engine makes.
export async function settleGenerated({ cwd, branch, generated = GENERATED, remote = 'origin', base, run = exec, push, timeout = DEFAULT_POLICY.pushTimeout, rebase = false, merged: madeMerge, limiter }) {
  const git = (...a) => run('git', a, { cwd, timeout });
  if (String(await git('rev-parse', '--abbrev-ref', 'HEAD')).trim() !== branch) return false;
  // The base the run started from (agent.base); not set: the remote's default branch, main only when git cannot say.
  base = String(base ?? await git('symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`).then(s => String(s).trim(), () => 'main')).replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), '');
  await git('fetch', '--quiet', remote, base);
  const how = f => generated.find(g => g.name === basename(f));
  // Settles the conflicts of the step in hand. main is the side the update brings in: stage 3 in a merge, stage 2 in a rebase.
  // A changelog keeps the branch's lines, then main's.
  const settle = async () => {
    const files = String(await git('diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
    if (!files.length || !files.every(how)) return false;
    const [mine, main] = rebase ? [3, 2] : [2, 3];
    for (const f of files) {
      if (how(f).take === 'union') {
        const stage = async n => String(await git('show', `:${n}:${f}`));
        const dir = String(await git('rev-parse', '--absolute-git-dir')).trim();
        const [o, b, t] = ['ours', 'base', 'theirs'].map(n => join(dir, `of-${n}`));
        writeFileSync(o, await stage(mine)); writeFileSync(b, await stage(1)); writeFileSync(t, await stage(main));
        writeFileSync(join(cwd, f), String(await git('merge-file', '-p', '--union', o, b, t)));
      } else {
        await git('checkout', rebase ? '--ours' : '--theirs', '--', f);
        if (how(f).run) await run('sh', ['-c', how(f).run], { cwd, timeout });
      }
      await git('add', '--', f);
    }
    return true;
  };
  if (rebase) {
    const ref = `refs/heads/${branch}`;
    const lease = String(await git('ls-remote', remote, ref)).trim().split(/\s+/)[0] || null;
    const step = (...a) => git('-c', 'core.editor=true', 'rebase', ...a).then(() => true, () => false);
    let done = await step(`${remote}/${base}`);
    while (!done) {
      if (!(await settle())) { await git('rebase', '--abort'); return false; }
      // A commit whose change main already holds once settled is still the branch's commit: it is kept, empty, never dropped.
      if (!String(await git('diff', '--cached', '--name-only')).trim()) await git('commit', '-q', '--allow-empty', '--no-verify', '-C', 'REBASE_HEAD');
      done = await step('--continue');
    }
    await (push ? push({ lease }) : pushed(limiter, `${ref}:${lease}`, () => git('push', `--force-with-lease=${ref}:${lease ?? ''}`, remote, `HEAD:${ref}`)));
    return true;
  }
  const before = String(await git('rev-parse', 'HEAD')).trim();
  if (!(await git('merge', '--no-edit', `${remote}/${base}`).then(() => true, () => false))) {
    if (!(await settle())) { await git('merge', '--abort'); return false; }
    await git('commit', '--no-edit');
  }
  const head = String(await git('rev-parse', 'HEAD')).trim();
  if (head !== before && String(await git('rev-list', '--parents', '-n', '1', head)).trim().split(/\s+/).length > 2) await madeMerge?.(head);
  await (push ? push() : pushed(limiter, `${branch}`, () => git('push', remote, `refs/heads/${branch}`)));
  return true;
}
