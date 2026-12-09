// The GitHub adapter, through git and the gh CLI: push a branch, open or reuse a pull request,
// read its checks, spot a merge conflict, merge or arm auto-merge, and cut a release.
// Every gh call passes a shared rate guard first, so many jobs on one token back off together.
import { exec } from './exec.mjs';
import { classify as classifyError, isRateFault, isServerFault } from '../src/error-kind.mjs';

export class RateLimited extends Error {
  constructor(retryAt) {
    super(`GitHub rate limit low; retry after ${new Date(retryAt).toISOString()}`);
    this.rateLimited = true;
    this.retryAt = retryAt;
  }
}

// Reads `gh api rate_limit` only on the first call, every `every` calls, when the reading is older
// than `maxAge`, or after its reset time; between readings it counts calls down from the last one.
// When fewer than `floor` calls are left it throws RateLimited with the reset time, never sleeping: the run's
// step waits and the controller resumes it after the reset. An unreadable limit never blocks.
export function rateGuard({ floor = 100, every = 50, maxAge = 5 * 60_000, now = Date.now } = {}) {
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
      if (remaining - calls <= floor) throw new RateLimited(Math.max(reset, now() + 1000));
      calls++;
    },
    // GitHub said the limit is hit: treat it as spent until the reset, or a minute if unknown.
    exhausted() { remaining = 0; calls = 0; readAt = now(); reset = Math.max(reset, now() + 60_000); },
  };
}

const shared = rateGuard();

// The kind of a GitHub or git error, which decides retry or stop: transient (network, 5xx, GraphQL, a rate limit),
// conflict, checks-failed, billing (GitHub would not run the checks: the account's payments or spending limit),
// refused (the remote turned a push away) or fatal. A kind set on the error wins.
// GitHub's words, in a failed check's annotations, when it would not run a job for the account's billing.
const BILLING = /account payments have failed|spending limit/i;
// The check run id in a check's link: an Actions job (…/runs/1/job/2) or a check run (…/runs/2).
const checkRunId = url => /\/(?:job|runs)\/(\d+)\/?$/.exec(url ?? '')?.[1];
export const errorKind = classifyError;
const withKind = e => (e && typeof e === 'object' && !e.kind ? Object.assign(e, { kind: errorKind(e) }) : e);

// A push the remote turned away. The lease or the remote moved under us (another push came between the fetch and
// this push): transient, as the next try fetches again. A hook, a protected branch or no access: refused.
function pushError(e, branch) {
  const msg = String(e?.message ?? e);
  const kind = /stale info|fetch first|non-fast-forward|cannot lock ref/i.test(msg) ? 'transient'
    : /failed to push some refs|hook declined|denied|GH00\d/i.test(msg) ? 'refused' // the remote's own refusal, whatever else its output says
    : isServerFault(e) ? 'transient'
    : /rejected|declined|protected branch|permission|refused/i.test(msg) ? 'refused' : 'fatal';
  return Object.assign(new Error(`push of ${branch} ${kind === 'refused' ? 'refused' : 'failed'}: ${msg}`), { kind, out: e?.out, err: e?.err });
}

// GitHub's two wordings for a merge method the repository refuses.
const NOT_ALLOWED = /merge method \w+ merging is not allowed|\w+ merges are not allowed/i;
const METHODS = ['squash', 'rebase', 'merge'];

export const NO_CHANGE = 'no-change';
// armMerge's answer when the repo allows no auto-merge and checks still run: the merged wait merges once they pass.
export const MERGE_LATER = 'merge-when-green';

// GitHub's list price per billable minute of a standard runner, by its OS; config github.minuteCost overrides.
const MINUTE_COST = { UBUNTU: 0.008, WINDOWS: 0.016, MACOS: 0.08 };

// requiredCheck: the one check that decides a merge; empty = every check counts.
export function github({ repo, requiredCheck, run: runWith = exec, cwd, guard = shared, minuteCost = MINUTE_COST, base: cfgBase, remote: cfgRemote = 'origin', limits = {}, deploy } = {}) {
  const { callMs = 120_000, pushMs = 300_000, grace } = limits; // the policy's call and push timeouts and kill grace (the engine passes them)
  // The repository's base branch and remote (adapters.agent.base and remote): the one value every push, diff and pull
  // request here uses, the same one the run's worktree started from. Not set: the remote's default branch, origin.
  const baseName = cfgBase ? String(cfgBase).replace(/^refs\/heads\//, '').replace(new RegExp(`^${cfgRemote}/`), '') : undefined;
  // No gh or git call waits the exec default of 30 minutes: reads stop after 2 minutes, a push after 5. A call that
  // timed out is a short fault (see errorKind), so the step waits and tries again.
  const run = (cmd, args, opts) => runWith(cmd, args, { timeout: cmd === 'git' && args[0] === 'push' ? pushMs : callMs, ...(grace != null && { grace }), ...opts });
  const fetchBase = (base, dir, remote) => run('git', ['fetch', '--quiet', remote, `+${base === 'HEAD' ? 'HEAD' : `refs/heads/${base}`}:refs/remotes/${remote}/${base}`], dir ? { cwd: dir } : undefined);
  const gh = async (...a) => {
    await guard.before(run);
    // gh api takes the repository in its path, never as --repo.
    try { return await run('gh', [...a, ...(repo && a[0] !== 'api' ? ['--repo', repo] : [])], cwd ? { cwd } : undefined); }
    catch (e) {
      if (isRateFault(e)) guard.exhausted();
      // A server fault is not slept out here: it leaves as a transient error and the runner holds the step and tries again.
      throw withKind(e);
    }
  };
  const json = async (...a) => JSON.parse((await gh(...a)) || 'null');
  const required = (rollup = []) => (requiredCheck ? (rollup ?? []).filter(c => (c.name ?? c.context) === requiredCheck) : rollup);
  const api = `repos/${repo ?? '{owner}/{repo}'}`;
  // The merge methods the repository allows, read once; an unreadable answer leaves all three to try.
  let methods;
  const allowed = async () => methods ??= await json('api', api).then(r => {
    const ok = METHODS.filter(m => r?.[m === 'merge' ? 'allow_merge_commit' : `allow_${m}_merge`] !== false);
    return ok.length ? ok : METHODS;
  }, e => { if (isRateFault(e)) throw e; return METHODS; });
  return {
    name: 'github',
    // Idempotent and safe: read the remote branch first, then push with that value as the lease. A remote branch that
    // is an ancestor of ours takes a plain push; one that holds other commits (an earlier run of the ticket) is
    // replaced only if it is still the value read; no remote branch must still be none. Same tip: nothing to push.
    // Pushes the named local branch, never HEAD: the checkout this runs in may sit on main while the run's work
    // lives on its own branch (a worktree shares the branch refs).
    // commit: the exact commit the outbound screen read (tip); the push sends it, never what the branch name points at now.
    async push({ branch, commit, cwd: dir = cwd, remote = cfgRemote }) {
      const git = (...a) => run('git', a, dir ? { cwd: dir } : undefined);
      const ref = `refs/heads/${branch}`;
      const ours = commit ?? String(await git('rev-parse', '--verify', ref)).trim();
      let theirs;
      try { theirs = String(await git('ls-remote', remote, ref)).trim().split(/\s+/)[0] || null; }
      catch (e) { throw pushError(e, branch); }
      if (theirs === ours) return branch;
      let lease = `--force-with-lease=${ref}:`;
      if (theirs) {
        try { await git('fetch', '--quiet', remote, `+${ref}:refs/remotes/${remote}/${branch}`); }
        catch (e) { throw pushError(e, branch); }
        const ahead = await git('merge-base', '--is-ancestor', theirs, ours).then(() => true, () => false);
        lease = ahead ? null : `--force-with-lease=${ref}:${theirs}`;
      }
      try { await git('push', ...(lease ? [lease] : []), remote, `${ours}:${ref}`); }
      catch (e) { throw pushError(e, branch); }
      return branch;
    },
    // The commit a branch points at now: the one the screen reads and the push then sends.
    async tip({ branch, cwd: dir = cwd }) {
      return String(await run('git', ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], dir ? { cwd: dir } : undefined)).trim();
    },
    // Every commit the branch (or the commit) adds to the base (the remote's default branch unless named), message and patch, for the
    // outbound screen (a push sends each commit, not only their net change), and whether the base already names a text (a host the repository used before).
    // The base is fetched first, never trusted from a local ref the agent could move; a fetch or a read that fails, or a diff too long to read whole, throws.
    async diff({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      await fetchBase(base, dir, remote);
      return String(await run('git', ['-c', 'core.quotePath=false', 'log', '-p', '--cc', '--text', '--reverse', '--no-color', '--no-ext-diff', '--no-textconv', '-M', '-U0', '--format=%x00%B%n%x00%x00', `${remote}/${base}..${commit ?? `refs/heads/${branch}`}`], { ...(dir && { cwd: dir }), whole: true }));
    },
    async named(text, { base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote } = {}) {
      await fetchBase(base, dir, remote);
      return run('git', ['grep', '-q', '-F', '-e', text, `${remote}/${base}`], dir ? { cwd: dir } : undefined).then(() => true, () => false);
    },
    async findPr(branch) {
      return (await json('pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url', '--limit', '1'))?.[0] ?? null;
    },
    // Opens a pull request for the branch, or returns the one already open for it.
    // The open pull requests whose branch starts with prefix: { number, head }.
    async openPrs(prefix) {
      return ((await json('pr', 'list', '--state', 'open', '--json', 'number,headRefName', '--limit', '1000')) ?? [])
        .filter(p => p.headRefName.startsWith(prefix)).map(p => ({ number: p.number, head: p.headRefName }));
    },
    async closePr(number, comment) { await gh('pr', 'close', String(number), '--comment', comment); },
    async openPr({ branch, title, body, base }) {
      const open = await this.findPr(branch);
      if (open) return open.url;
      // A branch with no commits past the base: the work is already on main. Not a failure; there is nothing to merge.
      let out;
      try { out = await gh('pr', 'create', '--head', branch, '--title', title, '--body', body, ...((base ?? baseName) ? ['--base', base ?? baseName] : [])); }
      catch (e) {
        if (!/No commits between/i.test(String(e.message ?? e))) throw e;
        // Only a branch that reached this repository and holds nothing new is "no change". A branch missing here
        // means the push went to another repository (origin's push URL differs), and its work would be lost.
        const there = repo ? (await run('git', ['ls-remote', `https://github.com/${repo}.git`, `refs/heads/${branch}`], cwd ? { cwd } : undefined)).trim() : 'unknown';
        if (!there) throw new Error(`branch ${branch} is not in ${repo}: the push went elsewhere; check origin's push URL against adapters.github`);
        return NO_CHANGE;
      }
      return out.trim().split('\n').at(-1);
    },
    // The pull request as the engine reads it, in no host's words: state ('open', 'merged' or 'closed'), whether it
    // conflicts with the base, whether it is behind the base, its checks (failing and pending names, and the links of
    // the cancelled ones), its branch and its head commit.
    async pr(number) {
      const p = await json('pr', 'view', String(number), '--json', 'state,mergeable,mergeStateStatus,statusCheckRollup,headRefName,headRefOid');
      if (!p) return p;
      const rollup = required(p.statusCheckRollup);
      const { failing, pending } = summarizeChecks(rollup);
      return { state: String(p.state).toLowerCase(), conflicting: p.mergeable === 'CONFLICTING', behind: p.mergeStateStatus === 'BEHIND',
        checks: { failing, pending, cancelled: (rollup ?? []).filter(c => c.conclusion === 'CANCELLED' && c.detailsUrl).map(c => c.detailsUrl) }, branch: p.headRefName, head: p.headRefOid };
    },
    // Deletes a merged branch on GitHub; one that is already gone is no error.
    async deleteBranch(branch) {
      try { await gh('api', '-X', 'DELETE', `${api}/git/refs/heads/${branch}`); }
      catch (e) { if (!/reference does not exist|HTTP 422|HTTP 404/i.test(String(e.message))) throw e; }
    },
    // pass: all done and none failed; fail: any failed (named); pending: some still run; none: no checks yet.
    // A failed check whose annotations say GitHub would not run it for billing throws a billing error.
    async checks(number) {
      const rollup = required((await json('pr', 'view', String(number), '--json', 'statusCheckRollup'))?.statusCheckRollup);
      const sum = summarizeChecks(rollup);
      for (const c of rollup ?? []) {
        const id = sum.failing.includes(c.name ?? c.context) && checkRunId(c.detailsUrl);
        const notes = id ? await json('api', `${api}/check-runs/${id}/annotations`) : [];
        const refusal = (notes ?? []).find(a => BILLING.test(a.message));
        if (refusal) throw Object.assign(new Error(`GitHub refused to run ${c.name}: ${refusal.message}`), { kind: 'billing' });
      }
      return sum;
    },
    // Runs the failed jobs of the pull request's failed checks again (gh run rerun --failed), once per workflow run.
    async rerunFailed(number) {
      const rollup = required((await json('pr', 'view', String(number), '--json', 'statusCheckRollup'))?.statusCheckRollup);
      const { failing } = summarizeChecks(rollup);
      const runs = new Set((rollup ?? []).filter(c => failing.includes(c.name ?? c.context)).map(c => /\/actions\/runs\/(\d+)/.exec(c.detailsUrl ?? '')?.[1]).filter(Boolean));
      for (const id of runs) await gh('run', 'rerun', id, '--failed');
    },
    // The CI a pull request's head used: the minutes of its finished workflow runs and their spend (billable minutes
    // at minuteCost by runner OS). { head, minutes, cost }.
    async ciUsage(number) {
      const head = (await json('pr', 'view', String(number), '--json', 'headRefOid'))?.headRefOid;
      const at = `repos/${repo ?? '{owner}/{repo}'}/actions/runs`;
      const runs = (await json('api', `${at}?head_sha=${head}&per_page=100`))?.workflow_runs ?? [];
      let ms = 0, cost = 0;
      for (const r of runs.filter(r => r.status === 'completed')) {
        const t = await json('api', `${at}/${r.id}/timing`);
        ms += t?.run_duration_ms ?? 0;
        for (const [os, b] of Object.entries(t?.billable ?? {})) cost += (b.total_ms / 60_000) * (minuteCost[os] ?? 0);
      }
      return { head, minutes: ms / 60_000, cost: Math.round(cost * 1e6) / 1e6 };
    },
    // The deploy of a merged pull request's commit: null when the config names no deploy environment, else success,
    // failure (any deployment failed or errored) or pending (none yet, or one still goes).
    async deploy(number) {
      if (!deploy) return null;
      const sha = (await json('pr', 'view', String(number), '--json', 'mergeCommit'))?.mergeCommit?.oid;
      const list = sha ? (await json('api', `${api}/deployments?sha=${sha}&environment=${deploy}`)) ?? [] : [];
      const states = [];
      for (const d of list) states.push((await json('api', `${api}/deployments/${d.id}/statuses?per_page=1`))?.[0]?.state);
      if (states.some(x => x === 'failure' || x === 'error')) return 'failure';
      return states.length && states.every(x => x === 'success') ? 'success' : 'pending';
    },
    // true: conflicts with the base; false: merges cleanly; null: GitHub has not worked it out yet.
    async conflicts(number) {
      const { mergeable } = await json('pr', 'view', String(number), '--json', 'mergeable,mergeStateStatus');
      return mergeable === 'CONFLICTING' ? true : mergeable === 'MERGEABLE' ? false : null;
    },
    // Merges only the head the engine pushed: never a fork's pull request, never a head that moved past the local
    // branch tip, and GitHub itself refuses the merge if the head moves after this read (--match-head-commit).
    async merge(number, { auto = false, method } = {}) {
      method ??= (await allowed())[0];
      const p = await json('pr', 'view', String(number), '--json', 'title,state,headRefName,headRefOid,baseRefName,isCrossRepository');
      const refuse = (why, more = { kind: 'refused' }) => { throw Object.assign(new Error(`pull request ${number} not merged: ${why}`), more); };
      // Already merged (a run resumed after a crash between the merge and its record): the work is on the base; done.
      if (p?.state === 'MERGED') return 'merged';
      if (p?.state === 'CLOSED') refuse('it is closed');
      if (p?.isCrossRepository) refuse('it comes from a fork');
      const ours = String(await run('git', ['rev-parse', '--verify', `refs/heads/${p?.headRefName}`], cwd ? { cwd } : undefined).catch(() => '')).trim();
      if (!ours || ours !== p?.headRefOid) refuse(`its head ${p?.headRefOid} is not the commit the engine pushed (${ours || 'none'})`);
      // Held while the required check's newest run on the base branch failed: a merge would land on a red main.
      if (requiredCheck && p?.baseRefName) {
        const runs = (await json('api', `${api}/commits/${p.baseRefName}/check-runs?check_name=${encodeURIComponent(requiredCheck)}`))?.check_runs ?? [];
        const last = runs.sort((a, b) => b.id - a.id)[0];
        if (last && String(last.status).toLowerCase() === 'completed' && !['success', 'neutral', 'skipped'].includes(String(last.conclusion).toLowerCase()))
          refuse(`${requiredCheck} is red on ${p.baseRefName}`, { kind: 'transient', mainRed: true });
      }
      // A squash commit is the title and number only: GitHub's default message adds the pull request text and every
      // commit message, which can carry a tracker id into a public history.
      const msg = method === 'squash' ? ['--subject', p.title ? `${p.title} (#${number})` : `Pull request #${number}`, '--body', ''] : [];
      await gh('pr', 'merge', String(number), ...(auto ? ['--auto'] : []), `--${method}`, '--match-head-commit', ours, ...msg);
      return auto ? 'armed' : 'merged';
    },
    // Arms auto-merge, trying each method the repository allows in turn: a ruleset can refuse one the flags allow.
    // Without auto-merge it merges now when the checks pass, or answers MERGE_LATER while they run. A conflict or a
    // red main also answers MERGE_LATER: the merged wait looks again (and sends a conflict back to rebase).
    async armMerge(number, method) {
      // A conflict, or a race with another merge (the base moved): the merged wait looks again and retries.
      const conflict = m => /not mergeable|cannot be cleanly created|base branch was modified/i.test(m);
      let last;
      for (const m of method ? [method] : await allowed()) {
        try { return await this.merge(number, { auto: true, method: m }); }
        catch (e) {
          last = e;
          const msg = String(e.message);
          if (isRateFault(e)) throw e;
          if (e.mainRed) return MERGE_LATER;
          if (NOT_ALLOWED.test(msg)) continue;
          if (conflict(msg)) return MERGE_LATER;
          if (!/auto.?merge/i.test(msg)) throw e;
          const { state, failing } = await this.checks(number);
          if (state === 'pending') return MERGE_LATER;
          if (state !== 'pass' && state !== 'none') throw new Error(`auto-merge not allowed and checks are ${state}${failing.length ? `: ${failing.join(', ')}` : ''}`);
          try { return await this.merge(number, { method: m }); }
          catch (e2) {
            last = e2;
            if (NOT_ALLOWED.test(String(e2.message))) continue;
            if (conflict(String(e2.message))) return MERGE_LATER;
            throw e2;
          }
        }
      }
      throw last;
    },
    // Runs a check's failed jobs again, by the Actions run in its details link.
    async rerun(detailsUrl) {
      const id = String(detailsUrl).match(/\/actions\/runs\/(\d+)/)?.[1];
      if (id) await gh('run', 'rerun', id, '--failed');
    },
    // Turns auto-merge off again (a pause): the pull request stays open and unmerged.
    async disarmMerge(number) {
      // A pull request that is merged or closed has no armed merge: it counts as already disarmed.
      try { const pr = await this.pr(number); if (pr?.state && pr.state !== 'open') return; } catch { /* read failed: try the disarm itself */ }
      await gh('pr', 'merge', String(number), '--disable-auto');
    },
    // Merges main into a branch that is behind it (a repository that wants branches up to date).
    async updateBranch(number) { await gh('pr', 'update-branch', String(number)); },
    async merged(number) { return (await this.pr(number)).state === 'merged'; },
    // The pull requests merged in the last `days` days that touched a named path (a file, or a folder and what is in it).
    async recentMerges(paths, { days = 14, now = Date.now() } = {}) {
      if (!paths?.length) return [];
      const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
      const prs = await json('pr', 'list', '--state', 'merged', '--search', `merged:>=${since}`, '--json', 'number,title,files', '--limit', '100');
      const hit = f => paths.some(p => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`));
      return (prs ?? []).filter(pr => pr.files?.some(f => hit(f.path))).map(({ number, title }) => ({ number, title }));
    },
    // Creates the release for a tag, or returns the one that exists.
    async release({ tag, title = tag, notes, target }) {
      try { return (await json('release', 'view', tag, '--json', 'url')).url; }
      catch (e) { if (isRateFault(e) || e.rateLimited) throw e; }
      const out = await gh('release', 'create', tag, '--title', title, ...(notes ? ['--notes', notes] : ['--generate-notes']), ...(target ? ['--target', target] : []));
      return out.trim().split('\n').at(-1);
    },
  };
}

// pass: all done and none failed; fail: any failed (named); pending: some still run; none: no checks yet.
function summarizeChecks(rollup = []) {
  const failing = [], pending = [];
  for (const c of rollup ?? []) {
    const s = classify(c);
    if (s === 'fail') failing.push(c.name ?? c.context); else if (s === 'pending') pending.push(c.name ?? c.context);
  }
  const state = !rollup?.length ? 'none' : failing.length ? 'fail' : pending.length ? 'pending' : 'pass';
  return { state, failing, pending };
}

function classify(c) {
  if (c.__typename === 'StatusContext' || (c.context && !c.__typename)) {
    return c.state === 'SUCCESS' ? 'pass' : ['PENDING', 'EXPECTED'].includes(c.state) ? 'pending' : 'fail';
  }
  if (c.status !== 'COMPLETED') return 'pending';
  return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion) ? 'pass' : 'fail';
}

// The webhook door at /hooks/github: GitHub signs the body in this header and names the event in another. A merged pull
// request and a finished check become events, each with a stable key, so a delivery sent twice adds one event. The ticket
// of a branch: a branch the engine named (<prefix><ticket>) is its ticket; any other branch or a title is read for an id such as ENG-12.
export function githubHook({ prefix = 'of/' } = {}) {
  const ticketFor = (branch, ...texts) => {
    if (branch?.startsWith(prefix) && branch.length > prefix.length) return branch.slice(prefix.length);
    for (const t of [branch, ...texts]) { const m = t?.match(/\b([A-Za-z][A-Za-z0-9]*-\d+)\b/); if (m) return m[1].toUpperCase(); }
    return null;
  };
  return {
    name: 'github', signature: h => h['x-hub-signature-256'],
    event(body, { headers }) {
      const kind = headers['x-github-event'], repo = body?.repository?.full_name;
      if (kind === 'pull_request' && body.action === 'closed' && body.pull_request?.merged) {
        const pr = body.pull_request;
        return { key: `github:${repo}#${pr.number}:merged`, source: 'github', type: 'pr.merged', ticket: ticketFor(pr.head?.ref, pr.title),
          payload: { repo, number: pr.number, sha: pr.merge_commit_sha, branch: pr.head?.ref, url: pr.html_url } };
      }
      if (kind === 'check_run' && body.action === 'completed') {
        const c = body.check_run;
        const prs = (c.pull_requests ?? []).map(p => p.number);
        const branch = c.pull_requests?.[0]?.head?.ref ?? c.check_suite?.head_branch;
        return { key: `github:${repo}:check:${c.id}:${c.conclusion}`, source: 'github', type: 'check.finished', ticket: ticketFor(branch),
          payload: { repo, name: c.name, conclusion: c.conclusion, sha: c.head_sha, branch, prs, url: c.html_url } };
      }
      return null;
    },
  };
}
