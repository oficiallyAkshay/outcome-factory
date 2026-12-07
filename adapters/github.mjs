// The GitHub adapter, through git and the gh CLI: push a branch, open or reuse a pull request,
// read its checks, spot a merge conflict, merge or arm auto-merge, and cut a release.
// Every gh call passes a shared rate guard first, so many jobs on one token back off together.
import { exec } from './exec.mjs';

export class RateLimited extends Error {
  constructor(retryAt) {
    super(`GitHub rate limit low; retry after ${new Date(retryAt).toISOString()}`);
    this.rateLimited = true;
    this.retryAt = retryAt;
  }
}

// Reads `gh api rate_limit` only on the first call, every `every` calls, when the reading is older
// than `maxAge`, or after its reset time; between readings it counts calls down from the last one.
// When fewer than `floor` calls are left it sleeps until the reset if that is within `maxWait`,
// and otherwise throws RateLimited so the caller can try again later. An unreadable limit never blocks.
export function rateGuard({ floor = 100, every = 50, maxAge = 5 * 60_000, maxWait = 60_000, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let remaining = null, reset = 0, readAt = 0, calls = 0;
  async function read(run) {
    let r;
    try { r = JSON.parse(await run('gh', ['api', 'rate_limit'])).resources; } catch {}
    const low = [r?.core, r?.graphql].filter(Boolean).sort((a, b) => a.remaining - b.remaining)[0];
    if (!low) { remaining = Infinity; reset = 0; readAt = now(); calls = 0; return; } // unreadable: do not block, read again later
    remaining = low.remaining; reset = low.reset * 1000; readAt = now(); calls = 0;
  }
  return {
    async before(run) {
      const t = now();
      if (remaining === null || calls >= every || t - readAt >= maxAge || (t >= reset && remaining - calls <= floor)) await read(run);
      if (remaining - calls <= floor) {
        const wait = reset - now();
        if (wait > maxWait) throw new RateLimited(reset);
        if (wait > 0) await sleep(wait);
        await read(run);
        if (remaining - calls <= floor) throw new RateLimited(Math.max(reset, now() + maxWait));
      }
      calls++;
    },
    // GitHub said the limit is hit: treat it as spent until the reset, or a minute if unknown.
    exhausted() { remaining = 0; calls = 0; readAt = now(); reset = Math.max(reset, now() + 60_000); },
  };
}

const shared = rateGuard();
const isRateError = e => /rate limit/i.test(String(e?.message ?? e));

// GitHub's two wordings for a merge method the repository refuses.
const NOT_ALLOWED = /merge method \w+ merging is not allowed|\w+ merges are not allowed/i;

export const NO_CHANGE = 'no-change';
// armMerge's answer when the repo allows no auto-merge and checks still run: the merged wait merges once they pass.
export const MERGE_LATER = 'merge-when-green';

export function github({ repo, run = exec, cwd, guard = shared } = {}) {
  const gh = async (...a) => {
    await guard.before(run);
    try { return await run('gh', [...a, ...(repo ? ['--repo', repo] : [])], cwd ? { cwd } : undefined); }
    catch (e) { if (isRateError(e)) guard.exhausted(); throw e; }
  };
  const json = async (...a) => JSON.parse((await gh(...a)) || 'null');
  return {
    name: 'github',
    async push({ branch, cwd: dir = cwd, remote = 'origin' }) {
      // Push the named local branch, never HEAD: the checkout this runs in may sit on main while the run's work
      // lives on its own branch (a worktree shares the branch refs).
      await run('git', ['push', '--force-with-lease', '--set-upstream', remote, `refs/heads/${branch}:refs/heads/${branch}`], dir ? { cwd: dir } : undefined);
      return branch;
    },
    async findPr(branch) {
      return (await json('pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url', '--limit', '1'))?.[0] ?? null;
    },
    // Opens a pull request for the branch, or returns the one already open for it.
    async openPr({ branch, title, body, base }) {
      const open = await this.findPr(branch);
      if (open) return open.url;
      // A branch with no commits past the base: the work is already on main. Not a failure; there is nothing to merge.
      let out;
      try { out = await gh('pr', 'create', '--head', branch, '--title', title, '--body', body, ...(base ? ['--base', base] : [])); }
      catch (e) { if (/No commits between/i.test(String(e.message ?? e))) return NO_CHANGE; throw e; }
      return out.trim().split('\n').at(-1);
    },
    async pr(number) {
      return json('pr', 'view', String(number), '--json', 'state,mergeable,mergeStateStatus,statusCheckRollup,url');
    },
    // pass: all done and none failed; fail: any failed (named); pending: some still run; none: no checks yet.
    async checks(number) {
      const rollup = (await json('pr', 'view', String(number), '--json', 'statusCheckRollup'))?.statusCheckRollup ?? [];
      const failing = [], pending = [];
      for (const c of rollup) {
        const name = c.name ?? c.context;
        const s = classify(c);
        if (s === 'fail') failing.push(name); else if (s === 'pending') pending.push(name);
      }
      const state = !rollup.length ? 'none' : failing.length ? 'fail' : pending.length ? 'pending' : 'pass';
      return { state, failing, pending };
    },
    // true: conflicts with the base; false: merges cleanly; null: GitHub has not worked it out yet.
    async conflicts(number) {
      const { mergeable } = await json('pr', 'view', String(number), '--json', 'mergeable,mergeStateStatus');
      return mergeable === 'CONFLICTING' ? true : mergeable === 'MERGEABLE' ? false : null;
    },
    async merge(number, { auto = false, method = 'squash' } = {}) {
      await gh('pr', 'merge', String(number), ...(auto ? ['--auto'] : []), `--${method}`);
      return auto ? 'armed' : 'merged';
    },
    // Arms auto-merge; where the repository does not allow it, merges now if the checks pass.
    // The merge methods the repository allows, first the preferred one (squash, then rebase, then merge).
    async methods() {
      await guard.before(run);
      const r = JSON.parse(await run('gh', ['repo', 'view', ...(repo ? [repo] : []), '--json', 'squashMergeAllowed,rebaseMergeAllowed,mergeCommitAllowed'], cwd ? { cwd } : undefined));
      return [r.squashMergeAllowed && 'squash', r.rebaseMergeAllowed && 'rebase', r.mergeCommitAllowed && 'merge'].filter(Boolean);
    },
    async armMerge(number, method) {
      try { return await this.merge(number, { auto: true, ...(method && { method }) }); }
      catch (e) {
        // The repository refuses this merge method: arm again with one it allows.
        if (!method && NOT_ALLOWED.test(String(e.message))) {
          const [allowed] = await this.methods();
          if (allowed) return this.armMerge(number, allowed);
        }
        if (!/auto.?merge/i.test(String(e.message)) || isRateError(e)) throw e;
        const { state, failing } = await this.checks(number);
        if (state === 'pending') return MERGE_LATER;
        if (state !== 'pass' && state !== 'none') throw new Error(`auto-merge not allowed and checks are ${state}${failing.length ? `: ${failing.join(', ')}` : ''}`);
        try { return await this.merge(number, method ? { method } : {}); }
        catch (e2) {
          // The repo refuses the default method too: merge with one it allows.
          if (method || !NOT_ALLOWED.test(String(e2.message))) throw e2;
          const [allowed] = await this.methods();
          if (!allowed) throw e2;
          return this.merge(number, { method: allowed });
        }
      }
    },
    async merged(number) { return (await this.pr(number)).state === 'MERGED'; },
    // Creates the release for a tag, or returns the one that exists.
    async release({ tag, title = tag, notes, target }) {
      try { return (await json('release', 'view', tag, '--json', 'url')).url; }
      catch (e) { if (isRateError(e) || e.rateLimited) throw e; }
      const out = await gh('release', 'create', tag, '--title', title, ...(notes ? ['--notes', notes] : ['--generate-notes']), ...(target ? ['--target', target] : []));
      return out.trim().split('\n').at(-1);
    },
  };
}

function classify(c) {
  if (c.__typename === 'StatusContext' || (c.context && !c.__typename)) {
    return c.state === 'SUCCESS' ? 'pass' : ['PENDING', 'EXPECTED'].includes(c.state) ? 'pending' : 'fail';
  }
  if (c.status !== 'COMPLETED') return 'pending';
  return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion) ? 'pass' : 'fail';
}
