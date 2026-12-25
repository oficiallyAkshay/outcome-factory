// The GitHub adapter, through git and the gh CLI. Every gh call passes a shared rate guard first, so many jobs on one
// token back off together.
import { checkRoots, ownRoot } from '../src/roots.mjs';
import { run as outboundRun } from './outbound.mjs';
// The commands of this adapter go through src/outbound.mjs: a refused answer of `gh` or `git` is logged with its target.
const outRun = target => (cmd, args, opts) => outboundRun({ call: cmd === 'git' ? 'git' : 'gh', target }, cmd, args, opts);
import { CLONOMETER_ACTION } from '../src/clonometer-check.mjs';
import { StringDecoder } from 'node:string_decoder';
import { logArgs, diffSplitter } from '../src/screen.mjs';
import { foldSaved } from './agent/fold-saved.mjs';
import { picturesCommit, UNFINISHED_MARK } from './agent/remote.mjs';
import { write, refuseSkipped } from '../src/github-write.mjs';
import { keptReads, isKept, notModified, plainFault } from '../src/kept-reads.mjs';
import { classify as classifyError, isRateFault, isServerFault, isMergeRefusal, NO_REBASE_TEXT } from '../src/error-kind.mjs';

export class RateLimited extends Error {
  constructor(retryAt) {
    super(`GitHub API rate limit low; retry after ${new Date(retryAt).toISOString()}`);
    this.rateLimited = true;
    this.github = true; // the host's limit: it holds the steps that need the host, never a new run (src/controller.mjs)
    this.retryAt = retryAt;
  }
}

// Between readings of `gh api rate_limit` it counts calls down from the last one. Below `floor` calls left it throws
// RateLimited with the reset time and never sleeps: the run's step waits and the controller resumes it after the reset.
// An unreadable limit never blocks. GitHub keeps two hourly budgets, REST ('core') and GraphQL: a call that names its
// budget is held only by that one, so a spent REST budget does not stop a GraphQL call. A call that names none is held by the lower.
const BUDGETS = ['core', 'graphql'];
export function rateGuard({ floor = 100, every = 50, maxAge = 5 * 60_000, now = Date.now, onRead } = {}) {
  const left = { core: null, graphql: null }; // each { remaining, reset, calls }
  let readAt = 0, calls = 0;
  async function read(run) {
    let r;
    try { r = JSON.parse(await run('gh', ['api', 'rate_limit'])).resources; } catch {}
    // A budget GitHub refused a call for stays spent until its reset time, whatever `rate_limit` says (live, 2026-12-23: it still showed
    // 3,387 of 5,000 GraphQL calls while GitHub refused them).
    for (const k of BUDGETS) if (left[k]?.spent && now() < left[k].reset) continue; else left[k] = r?.[k] ? { remaining: r[k].remaining, reset: r[k].reset * 1000, calls: 0 } : { remaining: Infinity, reset: 0, calls: 0 };
    // A budget GitHub did not name is as the one it did: the lower of the two holds a call, as before.
    if (r?.core && !r.graphql) left.graphql = { ...left.core }; else if (r?.graphql && !r.core) left.core = { ...left.graphql };
    readAt = now(); calls = 0;
    if (r) try { onRead?.(r); } catch {}
  }
  const low = kinds => kinds.map(k => left[k]).sort((a, b) => (a.remaining - a.calls) - (b.remaining - b.calls))[0];
  return {
    async before(run, kind) {
      const kinds = BUDGETS.includes(kind) ? [kind] : BUDGETS, t = now();
      if (left.core === null || calls >= every || t - readAt >= maxAge || kinds.some(k => t >= left[k].reset && left[k].remaining - left[k].calls <= floor)) await read(run);
      const b = low(kinds);
      if (b.remaining - b.calls <= floor) throw new RateLimited(Math.max(b.reset, now() + 1000));
      calls++;
      for (const k of kinds) left[k].calls++;
    },
    // A call GitHub refused for a spent limit: the budget counts as spent until the reset time GitHub gave on the last reading
    // (a minute from now when it gave none or it has passed). Returns that time: the step waits until then, with no try between.
    exhausted(kind) {
      let at = 0;
      for (const k of BUDGETS.includes(kind) ? [kind] : BUDGETS) { left[k] = { remaining: 0, calls: 0, spent: true, reset: Math.max(left[k]?.reset ?? 0, now() + 60_000) }; at = Math.max(at, left[k].reset); }
      for (const k of BUDGETS) left[k] ??= { remaining: Infinity, reset: 0, calls: 0 };
      calls = 0; readAt = now();
      return at;
    },
  };
}

// The budget a gh call spends: `gh pr …` and `gh api graphql` are GraphQL; every other call (gh api, run, workflow, release) is REST.
export const budgetOf = a => (a[0] === 'pr' || (a[0] === 'api' && a[1] === 'graphql') ? 'graphql' : 'core');

const shared = rateGuard();

// A REST read with no write in it: `gh api <path>` with no method, field or input, and `gh run view`. Only these go to a lent token.
const WRITE_FLAGS = ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input'];
export const lendable = a => (a[0] === 'api' && a[1] !== 'graphql' && a[1] !== 'rate_limit' && !a.some(x => WRITE_FLAGS.includes(x))) || (a[0] === 'run' && a[1] === 'view');
// The answers that mean "not with this token": the lent token is spent, lacks the permission or does not see the repository.
const NOT_THIS_TOKEN = /HTTP 40[134]|not accessible by integration|bad credentials|refusing to allow a github app|without `?workflows?`? permission/i;
// A token is never part of an answer or an error: the lent one is cut out of whatever a call it went with says.
const hide = (e, token) => { for (const k of ['message', 'out', 'err']) if (typeof e?.[k] === 'string' && e[k].includes(token)) e[k] = e[k].split(token).join('***'); return e; };
const touchesWorkflows = files => (files ?? []).some(f => /^\.github\/workflows\//.test(String(f?.path ?? f)));

// The most bytes of paths one compare command takes: far under the limit of a command line.
const PATH_BATCH_BYTES = 60_000;

// A read token lent by a pool (config adapters.github.readToken; Pool Shark's `lend` and `report` commands fit). GitHub gives each
// GitHub App installation its own hourly budget, apart from the login's: the engine's REST reads spend that one, and the login's
// budget is left for the writes and for the people and agents who share the login. `lend` is a command that prints one JSON line
// { secret, lease, lease_ends_at }; `report` (optional) is a command that takes `<lease> --remaining <n> --reset-at <time>`, so
// the pool knows the budget and lends the token with the most room. Returns a function that gives the token in hand
// ({ token, run, guard, low(), spent() }) or null when the pool lends none: the login then serves the call, as with no pool.
export function lender({ lend, report, run = outRun('lender'), now = Date.now, retryMs = 60_000 } = {}) {
  let held = null, retryAt = 0;
  return async () => {
    if (!Array.isArray(lend) || !lend.length) return null;
    if (held && now() < held.until) return held;
    held = null;
    if (now() < retryAt) return null;
    try {
      const j = JSON.parse(await run(lend[0], lend.slice(1), { timeout: 60_000 }));
      const end = Date.parse(j?.lease_ends_at);
      if (!j?.secret || !Number.isFinite(end)) throw new Error('the pool lent no token');
      const token = j.secret, lease = j.lease;
      let reset = 0;
      const tell = (remaining, at) => {
        if (!Array.isArray(report) || !report.length || !lease) return;
        Promise.resolve().then(() => run(report[0], [...report.slice(1), lease, '--remaining', String(Math.max(0, Math.floor(remaining))), '--reset-at', new Date(at).toISOString()], { timeout: 30_000 })).catch(() => {});
      };
      const mine = {
        token, until: end - 5 * 60_000,
        run: (cmd, args, opts) => run(cmd, args, { ...opts, env: { ...opts?.env, GH_TOKEN: token } }),
        guard: rateGuard({ now, onRead: r => { if (r.core) { reset = r.core.reset * 1000; tell(r.core.remaining, reset); } } }),
        // Low: the next call asks the pool again after a short pause (it lends the token with the most room). Spent: the pool is told so.
        low() { if (held === mine) { held = null; retryAt = now() + retryMs / 2; } },
        spent() { tell(0, reset > now() ? reset : now() + 15 * 60_000); if (held === mine) held = null; },
      };
      held = mine;
    } catch { held = null; retryAt = now() + retryMs; }
    return held;
  };
}

// The visibility of many repositories in one GraphQL call (one point of the GraphQL budget, none of the REST one): a Map of
// slug -> 'public' | 'private' | null (GitHub does not know the repository, or will not say). When one repository is not found gh
// exits 1 and still prints the others, so the answer is then read from its output.
export async function visibilities(slugs, { run = outRun('visibility'), guard = shared, timeout = 120_000 } = {}) {
  const seen = new Map(slugs.map(s => [s, null]));
  const list = [...seen.keys()].filter(s => /^[\w.-]+\/[\w.-]+$/.test(s));
  if (!list.length) return seen;
  const query = `query{${list.map((s, i) => { const [owner, name] = s.split('/'); return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){isPrivate}`; }).join(' ')}}`;
  await guard.before(run, 'graphql');
  let text;
  try { text = await run('gh', ['api', 'graphql', '-f', `query=${query}`], { timeout }); }
  catch (e) {
    if (isRateFault(e)) guard.exhausted('graphql');
    if (isRateFault(e) || !e?.out) throw withKind(e);
    text = e.out;
  }
  let data;
  try { data = JSON.parse(text)?.data; } catch {}
  if (!data) throw new Error('GitHub gave no visibility for the repositories');
  list.forEach((s, i) => { const r = data[`r${i}`]; if (r) seen.set(s, r.isPrivate ? 'private' : 'public'); });
  return seen;
}

const BILLING = /account payments have failed|spending limit|actions budget|budget is preventing/i;
const TIME_LIMIT = /exceeded the maximum execution time/i;
const HANG_HINT = 'The job was stopped at its time limit, so it has no log: a test or command in it never ends (an open timer, handle or child process, or a wait on a state that never comes). Find what your change added that can hang, make it end, and run each test file by path.';
// The check run id in a check's link: an Actions job (…/runs/1/job/2) or a check run (…/runs/2).
const checkRunId = url => /\/(?:job|runs)\/(\d+)\/?$/.exec(url ?? '')?.[1];
const runIdOf = url => /\/actions\/runs\/(\d+)/.exec(url ?? '')?.[1];
// The run a check belongs to, as one address for all its jobs and attempts: a rerun gives each job a new address, so a
// "once" kept by job address never held (live, 2026-12-21: one pull request's checks ran 41 times in three hours).
const runUrlOf = url => String(url).replace(/(\/runs\/\d+)\/.*$/, '$1');
// One check for each name in a workflow: the one of the newest run (the highest run number). A pull request can hold two
// runs of one workflow on one commit (a push and a description edit seconds apart). The newer run cancels the older, or the
// older checked a description that has changed since. Either way the older run's checks are no verdict on the pull request:
// counted, each rerun of one run cancelled the other, with no end. A rerun keeps its run number, so it never makes an older
// run the newest by number. But the engine reruns a cancelled run, and the rerun may be the older number: its jobs start
// last, and the newer-numbered run holds only the cancelled jobs and an aggregate that failed because of them (OSS-4178).
// When every run of a workflow shows when its checks started, the run whose checks started last is the live one, and it
// alone speaks for its workflow. Otherwise the highest run number does, per check name. A check with no run in its address is always kept.
const startOf = c => { const t = Date.parse(c.startedAt ?? ''); return t > 0 ? t : 0; };
function newest(rollup) {
  if (!Array.isArray(rollup)) return rollup;
  const of = c => Number(/\/runs\/(\d+)/.exec(c.detailsUrl ?? '')?.[1]) || 0, flow = c => c.workflowName ?? '', key = c => `${flow(c)}\n${c.name ?? c.context}`, top = new Map();
  for (const c of rollup) top.set(key(c), Math.max(top.get(key(c)) ?? 0, of(c)));
  // The run of each workflow whose checks started last, when every one of its runs has a start time to compare.
  const runs = new Map();
  for (const c of rollup) if (of(c)) { const r = runs.get(flow(c)) ?? new Map(); r.set(of(c), Math.max(r.get(of(c)) ?? 0, startOf(c))); runs.set(flow(c), r); }
  const live = new Map();
  for (const [f, r] of runs) if (r.size > 1 && [...r.values()].every(Boolean)) live.set(f, [...r].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0]);
  // A run that still runs beats a finished run of its workflow that holds cancelled jobs: the cancel came from the run that
  // goes on (a rerun), and the finished run's aggregate, which started last, only failed because of it.
  for (const [f, r] of runs) {
    if (r.size < 2) continue;
    const mine = c => flow(c) === f && of(c);
    const going = new Set(rollup.filter(c => mine(c) && classify(c) === 'pending').map(of));
    const cut = new Set(rollup.filter(c => mine(c) && c.conclusion === 'CANCELLED').map(of));
    const pick = [...going].filter(id => !cut.has(id)).sort((a, b) => b - a)[0];
    if (pick && [...cut].some(id => id !== pick)) live.set(f, pick);
  }
  return rollup.filter(c => !of(c) || (live.has(flow(c)) ? of(c) === live.get(flow(c)) : of(c) === top.get(key(c))));
}
// The runs that hold a cancelled job. A required check that failed beside them (the aggregate of a run a newer push cut off) is no verdict
// on the branch, though the cancelled jobs are not required checks themselves: the run is named so it runs again (OSS-4707, pull request 876).
const cancelledOf = rollup => (rollup ?? []).filter(c => c.conclusion === 'CANCELLED' && c.detailsUrl).map(c => runUrlOf(c.detailsUrl));
const withKind = e => (e && typeof e === 'object' && !e.kind ? Object.assign(e, { kind: classifyError(e) }) : e);

// A moved lease or remote is transient (the next try reads it again); a hook, a protected branch or no access is refused.
function pushError(e, branch) {
  const msg = String(e?.message ?? e);
  const kind = /stale info|fetch first|non-fast-forward|cannot lock ref/i.test(msg) ? 'transient'
    : /failed to push some refs|hook declined|denied(?! \(publickey)|GH00\d/i.test(msg) ? 'refused' // the remote's own refusal, whatever else its output says
    : isServerFault(e) ? 'transient'
    : /rejected|declined|protected branch|permission|refused/i.test(msg) ? 'refused' : 'fatal';
  return Object.assign(new Error(`push of ${branch} ${kind === 'refused' ? 'refused' : 'failed'}: ${msg}`), { kind, out: e?.out, err: e?.err });
}

const NOT_ALLOWED = /merge method \w+ merging is not allowed|\w+ merges are not allowed/i;
const METHODS = ['squash', 'rebase', 'merge'];

export const NO_CHANGE = 'no-change';
// armMerge's answer when the repo allows no auto-merge and checks still run: the merged wait merges once they pass.
export const MERGE_LATER = 'merge-when-green';

// The host's answer to a rerun of a check run that is still running ("This workflow is already running", "cannot be rerun: it is in progress").
const ALREADY_RUNNING = /already running|cannot be rerun[^\n]*\b(?:in progress|running)\b/i;

// How long the required checks read from GitHub are kept.
const REQUIRED_KEPT_MS = 86_400_000;
const PASSED_RUN = new Set(['success', 'neutral', 'skipped']);
// How long a workflow's missing run is waited for after the head was first seen (a path filter starts none).
const MISSING_RUN_MS = 3 * 60_000;
// When each head was first seen, for the whole process: the engine builds a new adapter for each look (githubFor), so a map held
// by one adapter would start the 3 minutes again at every look and a path-filtered workflow would hold the merge for ever.
const firstSeen = new Map();

// GitHub's list price per billable minute of a standard runner, by its OS; config github.minuteCost overrides.
const MINUTE_COST = { UBUNTU: 0.008, WINDOWS: 0.016, MACOS: 0.08 };

export function github({ repo, requiredCheck, run: runWith = outRun(repo ?? 'local'), cwd, guard = shared, minuteCost = MINUTE_COST, base: cfgBase, remote: cfgRemote = 'origin', limits = {}, deploy, releaseWorkflow, directPaths, ownRootBranches, settleMs = 5000, readToken, mergeToken, onNote, limiter, keepDir } = {}) {
  // keepDir: a folder for the answers of reads that seldom change, asked again with their ETag (src/kept-reads.mjs). None: every read is whole.
  const kept = keepDir ? keptReads(keepDir) : null;
  // limiter: { hold, settle } (src/pr-limit.mjs writeLimiter): every write below takes its turn from it through write() (src/github-write.mjs).
  // A write that goes round write() is refused, and its error names the limiter. With no limiter (a tool with no database) a write is marked only.
  const put = (kind, key, fn, o) => write(limiter, kind, `${repo ?? ''}:${key}`, fn, o);
  const guarded = refuseSkipped(runWith);
  // onNote(text): told once, for this adapter, when the merge token is refused for access and the login goes on in its place.
  let noted = false;
  // readToken: a lender (one for the process, src/engine.mjs) or the config's { lend, report }.
  const lend = typeof readToken === 'function' ? readToken : readToken ? lender({ ...readToken, run: guarded }) : null;
  // mergeToken: the same, for the merge, the auto-merge and the branch update only (config adapters.github.mergeToken).
  const lendMerge = typeof mergeToken === 'function' ? mergeToken : mergeToken ? lender({ ...mergeToken, run: guarded }) : null;
  const { callMs = 120_000, pushMs = 300_000, grace } = limits;
  // The base branch and remote (adapters.agent.base and remote) every push, diff and pull request here uses: the same
  // ones the run's worktree started from. Not set: the remote's default branch, origin.
  const baseName = cfgBase ? String(cfgBase).replace(/^refs\/heads\//, '').replace(new RegExp(`^${cfgRemote}/`), '') : undefined;
  // No call waits the exec default of 30 minutes (reads 2, a push 5); a timeout is a short fault, so the step waits and tries again.
  const run = (cmd, args, opts) => guarded(cmd, args, { timeout: cmd === 'git' && args[0] === 'push' ? pushMs : callMs, ...(grace != null && { grace }), ...opts });
  // A base may come written as the worktree names it (`origin/main`, `refs/heads/main`); the remote knows the bare branch name.
  const bare = (base, remote) => (base === 'HEAD' ? base : String(base).replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), ''));
  const fetchBase = (base, dir, remote) => run('git', ['fetch', '--quiet', remote, `+${base === 'HEAD' ? 'HEAD' : `refs/heads/${base}`}:refs/remotes/${remote}/${base}`], dir ? { cwd: dir } : undefined);
  // own: the call goes with the login also when a token is lent (its answer depends on who asks).
  const call = own => async (...a) => {
    const budget = budgetOf(a);
    // gh api takes the repository in its path, never as --repo.
    const args = [...a, ...(repo && a[0] !== 'api' ? ['--repo', repo] : [])];
    // A REST read goes with the pool's lent token while it has room. A token that is low, spent or refused for this
    // repository gives the call back to the login, so the answer is the same as with no pool.
    const lent = !own && lend && lendable(a) ? await lend().catch(() => null) : null;
    if (lent) {
      try {
        await lent.guard.before(lent.run, budget);
        return await lent.run('gh', args, cwd ? { cwd } : undefined);
      } catch (e) {
        if (notModified(plainFault(e))) throw e; // an answer, not a refusal
        if (e?.rateLimited) lent.low();
        else if (isRateFault(e)) lent.spent();
        else if (!NOT_THIS_TOKEN.test(String(e?.message ?? e))) throw withKind(e);
      }
    }
    await guard.before(run, budget);
    try { return await run('gh', args, cwd ? { cwd } : undefined); }
    catch (e) {
      if (notModified(plainFault(e))) throw e;
      if (isRateFault(e) && e && typeof e === 'object') Object.assign(e, { github: true, retryAt: e.retryAt ?? guard.exhausted(budget) });
      throw withKind(e);
    }
  };
  const gh = call(false), ghOwn = call(true);
  // A merge, an armed or disarmed auto-merge and a branch update go with the merge token (the login opened the pull request and pushed
  // the branch, so GitHub credits a squash to it). No token, a token refused for access, a spent one, or a pull request that
  // changes a workflow file (the app may not) goes on with the login. A refusal of the merge itself is the answer: it is never tried again.
  const ghMerge = async (args, { workflows = false } = {}) => {
    const lent = lendMerge && !workflows ? await lendMerge().catch(() => null) : null;
    if (lent) {
      try {
        await lent.guard.before(lent.run, budgetOf(args));
        return await refuseSkipped(lent.run)('gh', [...args, ...(repo && args[0] !== 'api' ? ['--repo', repo] : [])], cwd ? { cwd } : undefined);
      } catch (e) {
        hide(e, lent.token);
        if (e?.rateLimited) lent.low();
        else if (isRateFault(e)) lent.spent();
        else if (!NOT_THIS_TOKEN.test(String(e?.message ?? e))) throw withKind(e);
        else if (!noted && onNote) { noted = true; try { onNote(`The merge app has no access to ${repo ?? 'the repository'}: the login merges instead.`); } catch {} }
      }
    }
    return gh(...args);
  };
  const json = async (...a) => JSON.parse((kept && a.length === 2 && a[0] === 'api' && isKept(a[1]) ? await kept.read(a[1], args => gh(...args)) : await gh(...a)) || 'null');
  // An extra read of a merge that the login's spent REST budget refuses gives nothing: the merge goes by the checks it already holds.
  const spentAsNone = async read => { try { return await read(); } catch (e) { if (e?.rateLimited) return null; throw e; } };
  // A pull request as `gh pr view --json` shows it, read over REST: the lent token reads it, and the login's GraphQL budget is
  // left alone. Only the fields asked for are returned. The merge commit is the pull request's own once it is merged.
  const restPr = async (number, fields = '') => {
    const p = await json('api', `${api}/pulls/${number}`);
    if (!p) return p;
    const files = fields.split(',').includes('files') ? ((await json('api', `${api}/pulls/${number}/files?per_page=100`)) ?? []).map(f => ({ path: f.filename })) : undefined;
    const sha = p.head?.sha;
    const runs = sha ? (await json('api', `${api}/commits/${sha}/check-runs?per_page=100`))?.check_runs ?? [] : [];
    const statuses = sha ? (await json('api', `${api}/commits/${sha}/status`))?.statuses ?? [] : [];
    const up = x => (x == null ? x : String(x).toUpperCase());
    return {
      url: p.html_url, title: p.title, state: p.merged ? 'MERGED' : p.state === 'closed' ? 'CLOSED' : 'OPEN',
      mergeable: p.mergeable === true ? 'MERGEABLE' : p.mergeable === false ? 'CONFLICTING' : 'UNKNOWN', mergeStateStatus: up(p.mergeable_state) ?? 'UNKNOWN',
      files, headRefName: p.head?.ref, headRefOid: sha, baseRefName: p.base?.ref, changedFiles: p.changed_files, autoMergeRequest: p.auto_merge ?? null,
      isCrossRepository: !p.head?.repo || p.head.repo.full_name !== p.base?.repo?.full_name,
      mergeCommit: p.merged && p.merge_commit_sha ? { oid: p.merge_commit_sha } : null,
      statusCheckRollup: [
        ...runs.map(r => ({ __typename: 'CheckRun', name: r.name, status: up(r.status), conclusion: up(r.conclusion), detailsUrl: r.details_url })),
        ...statuses.map(x => ({ __typename: 'StatusContext', context: x.context, state: up(x.state) })),
      ],
    };
  };
  // One GraphQL read with the lent token, from that token's own GraphQL budget: its parsed answer, or null when there is no token, its
  // budget is low or spent, or GitHub refuses it. Null is no fault: the caller then reads the same thing over REST.
  const lentGraph = async args => {
    const lent = lend ? await lend().catch(() => null) : null;
    if (!lent) return null;
    try {
      await lent.guard.before(lent.run, 'graphql');
      return JSON.parse((await lent.run('gh', args, cwd ? { cwd } : undefined)) || 'null');
    } catch (e) {
      if (isRateFault(e)) lent.guard.exhausted('graphql');
      return null;
    }
  };
  // A pull request read (state, head, checks, merge commit) is one `gh pr view`, a GraphQL call: with the lent token where there is one,
  // else with the login. A GraphQL budget that is spent or refused gives the read to REST (three calls or more), so it never holds a read.
  const prView = async (number, fields) => {
    const rest = async () => { const p = await restPr(number, fields); return p && Object.fromEntries(fields.split(',').map(f => [f, p[f]])); };
    if (lend) {
      const seen = await lentGraph(['pr', 'view', String(number), '--json', fields, ...(repo ? ['--repo', repo] : [])]);
      return seen && fields.split(',').every(f => f in seen) ? seen : rest();
    }
    try { return await json('pr', 'view', String(number), '--json', fields); }
    catch (e) { if (e?.rateLimited || isRateFault(e)) return rest(); throw e; }
  };
  // A rerun the host refuses because the run is already running is a rerun that worked: the checks are running again.
  const rerunRun = async id => {
    try { await put('run.rerun', `rerun:${id}`, () => gh('run', 'rerun', id, '--failed')); }
    catch (e) { if (!ALREADY_RUNNING.test(String(e?.message ?? e))) throw e; }
  };
  const api = `repos/${repo ?? '{owner}/{repo}'}`;
  // The required checks of the base branch: the setting wins; with none, GitHub's rules of the branch name them (classic branch
  // protection when the rules name none), and the answer is kept for a day. A read that fails gives the last answer, or none, and is
  // not kept. `requiredRead` throws on a fault; `requiredChecks` never does.
  let known = null;
  const requiredRead = async onBranch => {
    if (requiredCheck) return [requiredCheck];
    if (known && Date.now() - known.at < REQUIRED_KEPT_MS) return known.list;
    const branch = onBranch ?? baseName ?? (await json('api', api))?.default_branch;
    if (!branch) return [];
    const names = new Set();
    for (const r of [(await json('api', `${api}/rules/branches/${encodeURIComponent(branch)}`)) ?? []].flat())
      if (r?.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks ?? []) if (c?.context) names.add(c.context);
    if (!names.size) {
      try {
        const p = await json('api', `${api}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`);
        for (const c of [...(p?.contexts ?? []), ...(p?.checks ?? []).map(x => x?.context)]) if (c) names.add(c);
      } catch (e) { if (!/HTTP 404|not protected|not enabled/i.test(String(e?.message ?? e))) throw e; }
    }
    known = { at: Date.now(), list: [...names] };
    return known.list;
  };
  const requiredChecks = async branch => { try { return await requiredRead(branch); } catch { return known?.list ?? []; } };
  const finishedOf = runs => runs.filter(r => String(r.status).toLowerCase() === 'completed' && String(r.conclusion).toLowerCase() !== 'cancelled').sort((a, b) => b.id - a.id)[0] ?? null;
  // The newest finished run of each named check at a commit (a cancelled run is no result): { name, run } for each, run null when none.
  const finishedAt = async (sha, names) => {
    const out = [];
    for (const name of names) {
      const runs = (await json('api', `${api}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&per_page=100`))?.check_runs ?? [];
      out.push({ name, run: finishedOf(runs) });
    }
    return out;
  };
  // The runs of the named checks at the newest 20 commits of a branch, in one GraphQL query with the lent token: [{ sha, runs }] with
  // one list for each name, each run as the REST API shows it. Null when it cannot be read whole; the caller then asks for each
  // commit and each check over REST, up to 21 calls for one check.
  const mainRuns = async (branch, names) => {
    if (!lend || !/^[^/]+\/[^/]+$/.test(repo ?? '')) return null;
    const [owner, name] = repo.split('/'), q = JSON.stringify;
    const checks = names.map((n, i) => `c${i}:checkRuns(first:50,filterBy:{checkName:${q(n)}}){pageInfo{hasNextPage} nodes{databaseId status conclusion permalink detailsUrl}}`).join(' ');
    const got = await lentGraph(['api', 'graphql', '-f', `query=query{repository(owner:${q(owner)},name:${q(name)}){ref(qualifiedName:${q(`refs/heads/${branch}`)}){target{... on Commit{history(first:20){nodes{oid checkSuites(first:50){pageInfo{hasNextPage} nodes{${checks}}}}}}}}}}`]);
    const nodes = got?.data?.repository?.ref?.target?.history?.nodes;
    if (got?.errors || !Array.isArray(nodes) || !nodes.length) return null;
    const out = [];
    for (const c of nodes) {
      const suites = c?.checkSuites;
      if (!Array.isArray(suites?.nodes) || suites.pageInfo?.hasNextPage || suites.nodes.some(s => names.some((_, i) => !Array.isArray(s?.[`c${i}`]?.nodes) || s[`c${i}`].pageInfo?.hasNextPage))) return null;
      out.push({ sha: c.oid, runs: names.map((_, i) => suites.nodes.flatMap(s => s[`c${i}`].nodes).map(r => ({ id: r.databaseId, status: r.status, conclusion: r.conclusion, html_url: r.permalink, details_url: r.detailsUrl }))) });
    }
    return out;
  };
  // See mainRun: the one read of the newest finished result, shared by the repair and by the hold on a merge.
  // A failed commit the culprit answer called "did not repeat" is cleared ({ sha, id }: the newest failed run the engine had seen): its
  // failed runs up to that id count as passed. A later failed run of it has a higher id and counts again (src/main-red.mjs).
  let clearedMain = null;
  const newestResult = async (branch, names) => {
    const whole = await mainRuns(branch, names);
    const got20 = whole ? whole.map(c => ({ sha: c.sha })) : await json('api', `${api}/commits?sha=${encodeURIComponent(branch)}&per_page=20`), list = Array.isArray(got20) ? got20 : [];
    const tip = list[0]?.sha;
    for (const [i, c] of list.slice(0, 20).entries()) {
      const got = whole ? names.map((name, n) => ({ name, run: finishedOf(whole[i].runs[n]) })) : await finishedAt(c.sha, names);
      const cleared = g => clearedMain?.sha === c.sha && (clearedMain.id == null || Number(g.run.id) <= Number(clearedMain.id));
      const bad = got.find(g => g.run && !PASSED_RUN.has(String(g.run.conclusion).toLowerCase()) && !cleared(g));
      const done = bad ? bad.run : got.every(g => g.run) ? got[0].run : null;
      const passedByClear = !bad && done && !PASSED_RUN.has(String(done.conclusion).toLowerCase());
      if (done) return { sha: c.sha, base: branch, tip, conclusion: passedByClear ? 'success' : String(done.conclusion).toLowerCase(), name: bad?.name ?? null, run: runIdOf(done.details_url) ?? null, id: done.id ?? null, url: done.html_url ?? done.details_url };
    }
    return null;
  };
  // The checks that count for a pull request: the required ones, less each failing check whose newest run on the base branch's
  // head failed too. A check red on main is not the branch's fault: it never sends the build to a fix round, which cannot make it
  // green, and never holds the merge. The base is read only when a check fails.
  const gated = async (rollup, base, all = false) => {
    // A merge counts every check, named as required or not: a red one beside the required ones holds it too.
    const names = all ? [] : await requiredChecks(base);
    const checks = newest(names.length ? (rollup ?? []).filter(c => names.includes(c.name ?? c.context)) : (rollup ?? [])), { failing } = summarizeChecks(checks);
    if (!failing.length || !base) return checks;
    const last = new Map();
    for (const r of (await json('api', `${api}/commits/${base}/check-runs?per_page=100`))?.check_runs ?? []) if (r?.name && !(last.get(r.name)?.id > r.id)) last.set(r.name, r);
    const red = new Set(failing.filter(n => { const r = last.get(n); return r && String(r.status).toLowerCase() === 'completed' && !['success', 'neutral', 'skipped'].includes(String(r.conclusion).toLowerCase()); }));
    return red.size ? checks.filter(c => !red.has(c.name ?? c.context)) : checks;
  };
  const rollupOf = async number => { const p = await prView(number, 'statusCheckRollup,baseRefName'); return gated(p?.statusCheckRollup, p?.baseRefName); };
  // The workflow files of the commit that run on a pull request: each starts a run for the head, unless its path filter leaves it out.
  const prWorkflows = async sha => {
    const git = (...a) => run('git', a, cwd ? { cwd } : undefined);
    const found = [];
    for (const f of String(await git('ls-tree', '-r', '--name-only', sha, '--', '.github/workflows')).split('\n').filter(f => /\.ya?ml$/.test(f)))
      if (/\bpull_request/.test(String(await git('show', `${sha}:${f}`)))) found.push(f);
    return found;
  };
  // firstSeen (above): a workflow whose run is still missing 3 minutes after the head was first seen is taken as left out by its path filter.
  // The workflow runs of a head, newest of each workflow file: null when they cannot be read (then only the checks speak).
  const runsOf = async sha => {
    const list = (await spentAsNone(() => json('api', `${api}/actions/runs?head_sha=${sha}&per_page=100`)))?.workflow_runs;
    if (!Array.isArray(list)) return null;
    const by = new Map();
    for (const r of list) { const k = String(r.path ?? r.name).replace(/@.*$/, ''); if (!(by.get(k)?.id > r.id)) by.set(k, r); }
    return by;
  };
  const num = t => t.replace(/^v/, '').split('.').map(Number);
  const newer = (a, b) => { const x = num(a), y = num(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0); return 0; };
  const holds = async (sha, ref) => ['ahead', 'identical'].includes((await json('api', `${api}/compare/${sha}...${ref}`))?.status);
  // A repository released by a workflow run, not a tag (repos.<name>.releaseWorkflow: the Mac app's app.yml publishes each mac/
  // change on main as the app release): a successful run publishes the version its log prints as `"version": "x.y.z"` (the feed
  // it writes), the form the app's fault reports carry. A run's version never changes, so each is read once.
  const runVersions = new Map();
  const runVersion = async id => {
    if (runVersions.has(id)) return runVersions.get(id);
    let v = null;
    for (const j of (await json('api', `${api}/actions/runs/${id}/jobs`))?.jobs ?? []) {
      v = /"version":\s*"v?(\d+(?:\.\d+)+)"/.exec(String(await gh('api', `${api}/actions/jobs/${j.id}/logs`)))?.[1] ?? null;
      if (v) break;
    }
    runVersions.set(id, v);
    return v;
  };
  // The first version a run that holds `sha` published that is newer than the version of the run before them: builds share a
  // version, and an earlier build of the same version lacks the fix, so a fault seen on it must not count against the fix.
  // The newest 30 successful runs are read, newest first, until one does not hold it. Null when no run holds it yet.
  const workflowRelease = async sha => {
    const runs = (await json('api', `${api}/actions/workflows/${releaseWorkflow}/runs?status=success&per_page=30${baseName ? `&branch=${baseName}` : ''}`))?.workflow_runs ?? [];
    const holding = [];
    let before = null;
    for (const r of runs) {
      if (!(await holds(sha, r.head_sha))) { before = r; break; }
      holding.push(r);
    }
    const prev = before && await runVersion(before.id);
    for (const r of holding.reverse()) {
      const v = await runVersion(r.id);
      if (v && (!prev || newer(prev, v) > 0)) return v;
    }
    return null;
  };
  // The oldest version tag (v1.2.3) whose commit holds `sha`, without its v; null when none does. The newest 50 tags are read,
  // newest first, until one does not hold it. A repository released by a workflow reads its runs instead.
  // The merge commit of a merged pull request, else null.
  const mergeCommit = async number => (await prView(number, 'mergeCommit'))?.mergeCommit?.oid ?? null;
  const releaseOf = async sha => {
    if (releaseWorkflow) return workflowRelease(sha);
    const tags = ((await json('api', `${api}/tags?per_page=50`)) ?? []).map(t => t.name).filter(n => /^v?\d+(\.\d+)+$/.test(n)).sort(newer);
    let found = null;
    for (const tag of tags) {
      if (!(await holds(sha, tag))) break;
      found = tag;
    }
    return found && found.replace(/^v/, '');
  };
  // Whether `head` is exactly GitHub's update of `ours`: a merge of ours (first parent) with a commit the base already holds,
  // whose tree is what git's own merge of the two gives. A branch that fell behind more than once has one such merge on top
  // of the other: each one down to ours must be that. Anything else (a commit pushed on top, a changed merge) is not.
  // `lowest` answers the commit the walk ends on when a step is no clean update of the one below it (null: not a pure chain).
  const updatedFrom = async (ours, head, base = baseName, lowest = false) => {
    const git = (...a) => run('git', a, cwd ? { cwd } : undefined);
    try {
      const b = bare(base ?? 'HEAD', cfgRemote);
      await git('fetch', '--quiet', cfgRemote, head, `+${b === 'HEAD' ? 'HEAD' : `refs/heads/${b}`}:refs/remotes/${cfgRemote}/${b}`);
      for (let at = head; at !== ours;) {
        const parents = String(await git('rev-parse', `${at}^@`)).trim().split(/\s+/);
        const step = parents.length === 2 && await git('merge-base', '--is-ancestor', parents[1], `refs/remotes/${cfgRemote}/${b}`).then(() => true, () => false);
        const tree = step && String(await git('merge-tree', '--write-tree', parents[0], parents[1])).trim().split('\n')[0];
        if (!step || !tree || tree !== String(await git('rev-parse', `${at}^{tree}`)).trim()) return lowest ? at : false;
        at = parents[0];
      }
      return lowest ? ours : true;
    } catch { return lowest ? null : false; }
  };
  // A pull request brought up to date by a rebase (updateBranch where only rebase merges are allowed) has GitHub's replay of our
  // commits on the base as its head: the same changes as ours, in a straight line on a base commit, with no merge commit.
  const rebasedFrom = async (ours, head, base = baseName) => {
    const git = (...a) => run('git', a, cwd ? { cwd } : undefined);
    try {
      const b = bare(base ?? 'HEAD', cfgRemote), onto = `refs/remotes/${cfgRemote}/${b}`;
      await git('fetch', '--quiet', cfgRemote, head, `+${b === 'HEAD' ? 'HEAD' : `refs/heads/${b}`}:${onto}`);
      if (String(await git('rev-list', '--merges', '-n', '1', head, '--not', onto)).trim()) return false;
      const lines = async (...a) => String(await git('cherry', ...a)).split('\n').filter(Boolean);
      const mine = (await lines(onto, ours)).filter(l => l.startsWith('+')), theirs = await lines(ours, head, onto);
      return !!theirs.length && theirs.length === mine.length && theirs.every(l => l.startsWith('-'));
    } catch { return false; }
  };
  // A branch rebased by one update and brought up to date by a merge after it (or the other way round, when the allowed methods changed
  // between two looks): clean merge updates on top, then a replay of our commits below them.
  const updatedAfterRebase = async (ours, head, base = baseName) => {
    const low = await updatedFrom(ours, head, base, true);
    return !!low && low !== head && low !== ours && await rebasedFrom(ours, low, base);
  };
  // Whether the head of `p` is `ours` plus one pictures commit; then the branch on the remote goes back to `ours` (only while it
  // still holds that head).
  const picturesOnTop = async (ours, p) => {
    const git = (...a) => run('git', a, cwd ? { cwd } : undefined);
    try {
      await git('fetch', '--quiet', cfgRemote, p.headRefOid);
      // Down from the head, each commit is a pictures commit or the saver's "of: unfinished" commit (one parent). The chain ends on ours, or
      // on GitHub's update of it (a merge or a replay of the base): the branch goes back to that commit, and the merge waits for its checks.
      let at = p.headRefOid, steps = 0, lifted = 0;
      for (; at !== ours && steps < 10; steps++) {
        // GitHub's clean updates of the branch can sit on top of the pictures commit (the update came after the push of the pictures).
        const low = await updatedFrom(ours, at, p.baseRefName, true);
        if (low && low !== at && low !== ours) { at = low; continue; }
        const pics = await picturesCommit(a => run('git', a), cwd ?? '.', at);
        if (pics) { at = pics.parent; lifted++; continue; }
        const [subject, parents = ''] = String(await git('log', '-1', '--format=%s%x00%P', at)).replace(/\n$/, '').split('\0');
        if (subject !== UNFINISHED_MARK || !/^\S+$/.test(parents.trim())) break;
        at = parents.trim(); lifted++;
      }
      if (!lifted || at === p.headRefOid) return false;
      if (at !== ours && !(await updatedFrom(ours, at, p.baseRefName) || await rebasedFrom(ours, at, p.baseRefName) || await updatedAfterRebase(ours, at, p.baseRefName))) return false;
      await put('git.push', `restore:${p.headRefName}:${p.headRefOid}`, () => git('push', '-q', `--force-with-lease=refs/heads/${p.headRefName}:${p.headRefOid}`, cfgRemote, `${at}:refs/heads/${p.headRefName}`));
      return true;
    } catch { return false; }
  };
  let methods;
  // The merge methods are read with the login: GitHub shows them only to a token that may push.
  const allowed = async () => methods ??= await ghOwn('api', api).then(t => JSON.parse(t || 'null')).then(r => {
    const ok = METHODS.filter(m => r?.[m === 'merge' ? 'allow_merge_commit' : `allow_${m}_merge`] !== false);
    return ok.length ? ok : METHODS;
  }, e => { if (isRateFault(e)) throw e; return METHODS; });
  return {
    name: 'github',
    slug: repo,
    // 'private' or 'public'; null when GitHub cannot say (the screen then treats the repository as public).
    async visibility() {
      if (!repo) return null;
      try { return (await json('api', api)).private === true ? 'private' : 'public'; } catch (e) { if (isRateFault(e) || e.rateLimited) throw e; return null; }
    },
    // When GitHub made this repository (ms), or null. A repository replaced under the same name is new here: its pull request numbers start again.
    async created() {
      if (!repo) return null;
      try { const t = Date.parse((await json('api', api)).created_at); return Number.isFinite(t) ? t : null; } catch (e) { if (isRateFault(e) || e.rateLimited) throw e; return null; }
    },
    // Whether GitHub keeps the repository archived (read only): true or false; a failed read throws (src/archived-wait.mjs).
    async archived() {
      if (!repo) return false;
      return (await json('api', api))?.archived === true;
    },
    // What src/clonometer-check.mjs judges: the repository's visibility, fork and archive state, the workflows of the default branch
    // that run the counter action with the result of the last finished run of each, and the README text. Only a public repository
    // that is not a fork and not archived is read further.
    async counterFacts() {
      if (!repo) return null;
      const info = await json('api', api);
      const facts = { visibility: info?.private === true ? 'private' : 'public', fork: info?.fork === true, archived: info?.archived === true, workflows: [], readme: '' };
      if (facts.visibility !== 'public' || facts.fork || facts.archived) return facts;
      const ref = `ref=${encodeURIComponent(info.default_branch ?? 'main')}`, text = f => Buffer.from(f?.content ?? '', 'base64').toString('utf8');
      const missing = e => { if (/\b404\b|not found/i.test(String(e?.message ?? e))) return null; throw e; };
      const files = (await json('api', `${api}/contents/.github/workflows?${ref}`).catch(missing)) ?? [];
      for (const f of files.filter(x => /\.ya?ml$/i.test(x.name))) {
        if (!text(await json('api', `${api}/contents/${f.path}?${ref}`)).includes(CLONOMETER_ACTION)) continue;
        const run = (await json('api', `${api}/actions/workflows/${encodeURIComponent(f.name)}/runs?status=completed&per_page=1`))?.workflow_runs?.[0];
        facts.workflows.push({ path: f.path, conclusion: run?.conclusion ?? null });
      }
      facts.readme = text(await json('api', `${api}/readme?${ref}`).catch(missing));
      return facts;
    },
    // Idempotent: read the remote branch, then push with that value as the lease, so a branch that moved since the read
    // is refused; a branch that is not there yet must still not be. Same tip: nothing to push.
    // Pushes the screened commit to the named branch, never HEAD or what the branch name points at now.
    // lease: the remote head the caller read before it rewrote the branch (a rebase); the push is refused when the branch moved since.
    async push({ branch, commit, cwd: dir = cwd, remote = cfgRemote, lease }) {
      const git = (...a) => run('git', a, dir ? { cwd: dir } : undefined);
      const ref = `refs/heads/${branch}`;
      const ours = commit ?? String(await git('rev-parse', '--verify', ref)).trim();
      let theirs = lease;
      if (theirs === undefined) {
        try { theirs = String(await git('ls-remote', remote, ref)).trim().split(/\s+/)[0] || null; }
        catch (e) { throw pushError(e, branch); }
      }
      if (theirs === ours) return branch;
      // A branch that does not build on the remote's default branch (cut from a clone with other history) is never pushed.
      const b = bare(baseName ?? 'HEAD', remote);
      try { await fetchBase(b, dir, remote); } catch (e) { throw pushError(e, branch); }
      // Its root commits are read against the remote main's, fresh: a branch of old history is never pushed (src/roots.mjs).
      await checkRoots(git, { branch, commit: ours, main: `refs/remotes/${remote}/${b}`, own: ownRootBranches });
      if (!ownRoot(branch, ownRootBranches)) {
        try { await git('merge-base', '--is-ancestor', `refs/remotes/${remote}/${b}`, ours); }
        catch (e) {
          if (e?.code !== 1) throw pushError(e, branch);
          throw Object.assign(new Error(`push of ${branch} refused: it does not build on ${remote}/${b}, so nothing was pushed; make the branch again from the current ${remote}/${b}`), { kind: 'refused' });
        }
      }
      try { await put('git.push', `push:${branch}:${ours}`, () => git('push', `--force-with-lease=${ref}:${theirs ?? ''}`, remote, `${ours}:${ref}`)); }
      catch (e) { throw e?.retryAt && !e.rateLimited ? e : pushError(e, branch); } // a turn the limiter holds back is no failed push
      return branch;
    },
    // The saved commits of stopped runs (adapters/agent/fold-saved.mjs) are folded into the commit after each, before the first push of
    // the branch; a commit the remote branch holds is left as it is. The local branch moves to the new tip only after the new commits
    // exist, and is the screen's to read next. Returns null when there is none, else { from, tip, stands }.
    async fold({ branch, title, cwd: dir = cwd, remote = cfgRemote }) {
      const git = (...a) => run('git', a, dir ? { cwd: dir } : undefined);
      const ref = `refs/heads/${branch}`, b = bare(baseName ?? 'HEAD', remote);
      await fetchBase(b, dir, remote);
      const tip = String(await git('rev-parse', '--verify', `${ref}^{commit}`)).trim();
      let theirs = String(await git('ls-remote', remote, ref).catch(() => '')).trim().split(/\s+/)[0] || null;
      if (theirs) {
        await git('fetch', '--quiet', remote, `+${ref}:refs/remotes/${remote}/${branch}`).catch(() => {});
        if (!await git('cat-file', '-e', `${theirs}^{commit}`).then(() => true, () => false)) theirs = null;
      }
      const f = await foldSaved({ git: a => git(...a), tip, main: `refs/remotes/${remote}/${b}`, remoteTip: theirs, title: title || `Work of ${branch}` });
      if (f) await git('update-ref', ref, f.tip, tip);
      return f;
    },
    // The branch with the author or committer of the named commits set to `name <email>`, every tree, message and date as it was:
    // fields is { <commit id>: Set of 'author' and 'committer' } (src/screen.mjs identityHits). Only the commits the branch adds
    // to its base are written again (a later one only for its new parent), and a signature is dropped, since it signed the old
    // commit. The local branch moves to the new tip when its tree is the old tip's; nothing is pushed here. Returns the new tip.
    async reauthor({ branch, commit, fields = {}, name, email, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      const git = (args, opts) => run('git', ['--no-replace-objects', ...args], { ...(dir && { cwd: dir }), ...opts });
      const ref = `refs/heads/${branch}`, old = commit ?? String(await git(['rev-parse', '--verify', `${ref}^{commit}`])).trim();
      const list = String(await git(['rev-list', '--reverse', '--topo-order', `refs/remotes/${remote}/${bare(base, remote)}..${old}`])).split('\n').filter(Boolean);
      const made = new Map();
      for (const id of list) {
        const raw = String(await git(['cat-file', 'commit', id], { whole: true })), cut = raw.indexOf('\n\n');
        const set = fields[id] ?? new Set(), head = [];
        let signed = false; // inside a signature header, whose next lines start with a space
        for (const line of raw.slice(0, cut).split('\n')) {
          if (signed && line.startsWith(' ')) continue;
          signed = /^gpgsig(-sha256)? /.test(line);
          if (signed) continue;
          const who = /^(author|committer) .*? (\d+ [+-]\d{4})$/.exec(line), parent = /^parent ([0-9a-f]+)$/.exec(line);
          head.push(who && set.has(who[1]) ? `${who[1]} ${name} <${email}> ${who[2]}` : parent ? `parent ${made.get(parent[1]) ?? parent[1]}` : line);
        }
        made.set(id, String(await git(['hash-object', '-t', 'commit', '-w', '--stdin'], { input: `${head.join('\n')}${raw.slice(cut)}` })).trim());
      }
      const tip = made.get(old) ?? old;
      if (tip === old) return old;
      const tree = async c => String(await git(['rev-parse', '--verify', `${c}^{tree}`])).trim();
      if (await tree(tip) !== await tree(old)) throw new Error(`the commits of ${branch} written again do not hold the same files`);
      await git(['update-ref', ref, tip, old]);
      return tip;
    },
    // The unpushed commits of the branch written again without the changes they make to `paths` (the owner picked "Take them out" for
    // lines in those paths, and the branch's last state no longer holds them). Done only when the branch's final files already match
    // the base at each path, so no file of the final change moves; a commit that the remote branch holds is never rewritten, and one
    // that touches a path is reported in `pushed`. A commit left empty is dropped; a signature is dropped. The local branch moves to the new
    // tip when its tree is the old tip's; nothing is pushed here. Returns { tip, pushed: [commit ids] }.
    async dropPaths({ branch, commit, paths = [], base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      const git = (args, opts) => run('git', ['--no-replace-objects', ...args], { ...(dir && { cwd: dir }), ...opts });
      const ref = `refs/heads/${branch}`, old = commit ?? String(await git(['rev-parse', '--verify', `${ref}^{commit}`])).trim();
      const b = bare(base, remote), main = `refs/remotes/${remote}/${b}`;
      await fetchBase(b, dir, remote);
      const same = { tip: old, pushed: [] };
      const at = async (c, p) => String(await git(['ls-tree', c, '--', p])).trim().split('\t')[0];
      for (const p of paths) if (await at(old, p) !== await at(main, p)) return same; // the final change still holds the path
      const list = String(await git(['rev-list', '--reverse', '--topo-order', `${main}..${old}`])).split('\n').filter(Boolean);
      if (String(await git(['rev-list', '--merges', `${main}..${old}`])).trim()) return same; // a merge is left as it is
      await git(['fetch', '--quiet', remote, `+${ref}:refs/remotes/${remote}/${branch}`]).catch(() => {});
      const theirs = await git(['rev-parse', '--verify', `refs/remotes/${remote}/${branch}^{commit}`]).then(o => String(o).trim(), () => null);
      const onRemote = new Set(theirs ? String(await git(['rev-list', `${main}..${theirs}`])).split('\n').filter(Boolean) : []);
      const touched = async id => {
        const kids = String(await git(['rev-list', '--parents', '-n', '1', id])).trim().split(/\s+/).slice(1);
        const out = await git(['diff-tree', '-r', '--root', '--name-only', '-z', ...(kids.length ? [kids[0]] : []), id]);
        return String(out).split('\0').filter(Boolean).some(f => paths.some(p => f === p || f.startsWith(`${p}/`)));
      };
      const pushed = [];
      for (const id of list) if (onRemote.has(id) && await touched(id)) pushed.push(id);
      if (pushed.length) return { tip: old, pushed };
      const index = String(await git(['rev-parse', '--git-path', 'of-drop-index'])).trim(), env = { GIT_INDEX_FILE: index };
      const made = new Map();
      try {
        for (const id of list) {
          const raw = String(await git(['cat-file', 'commit', id], { whole: true })), cut = raw.indexOf('\n\n');
          const parents = [], head = [];
          let signed = false;
          for (const line of raw.slice(0, cut).split('\n')) {
            if (signed && line.startsWith(' ')) continue;
            signed = /^gpgsig(-sha256)? /.test(line);
            if (signed) continue;
            const parent = /^parent ([0-9a-f]+)$/.exec(line);
            if (parent) parents.push(made.get(parent[1]) ?? parent[1]);
            else head.push(line);
          }
          let tree = String(await git(['rev-parse', `${id}^{tree}`])).trim();
          if (!onRemote.has(id) && await touched(id)) {
            await git(['read-tree', id], { env });
            for (const p of paths) {
              await git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', p], { env });
              const there = String(await git(['ls-tree', '-r', main, '--', p])).split('\n').filter(Boolean);
              for (const l of there) { const [meta, file] = l.split('\t'), [mode, , sha] = meta.split(' '); await git(['update-index', '--add', '--cacheinfo', `${mode},${sha},${file}`], { env }); }
            }
            tree = String(await git(['write-tree'], { env })).trim();
          }
          const before = parents[0] ? String(await git(['rev-parse', `${parents[0]}^{tree}`])).trim() : null;
          if (parents.length === 1 && tree === before && !onRemote.has(id)) { made.set(id, parents[0]); continue; } // nothing left of this commit
          const text = [...head.map(l => (l.startsWith('tree ') ? `tree ${tree}` : l)).filter(l => !/^parent /.test(l)).flatMap((l, i) => (i === 0 ? [l, ...parents.map(x => `parent ${x}`)] : [l]))].join('\n') + raw.slice(cut);
          made.set(id, String(await git(['hash-object', '-t', 'commit', '-w', '--stdin'], { input: text })).trim());
        }
      } finally { await run('rm', ['-f', index]).catch(() => {}); }
      const tip = made.get(old) ?? old;
      if (tip === old) return same;
      const tree = async c => String(await git(['rev-parse', '--verify', `${c}^{tree}`])).trim();
      if (await tree(tip) !== await tree(old)) throw new Error(`the commits of ${branch} written again do not hold the same files`);
      await git(['update-ref', ref, tip, old]);
      return { tip, pushed: [] };
    },
    // A commit status on the pushed head: { branch, commit?, context, state, description }.
    async status({ branch, commit, cwd: dir = cwd, context, state = 'success', description = '' }) {
      const sha = commit ?? String(await run('git', ['rev-parse', '--verify', `refs/heads/${branch}`], dir ? { cwd: dir } : undefined)).trim();
      await put('status', `status:${sha}:${context}:${state}`, () => gh('api', `${api}/statuses/${sha}`, '-f', `state=${state}`, '-f', `context=${context}`, '-f', `description=${description}`));
    },
    async tip({ branch, cwd: dir = cwd }) {
      return String(await run('git', ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], dir ? { cwd: dir } : undefined)).trim();
    },
    // Every commit the branch adds to the base, message and patch, for the outbound screen: a push sends each commit, not
    // only their net change. The base is fetched first, never trusted from a local ref the agent could move; a fetch
    // that fails, or a diff too long to read whole, throws.
    async diff({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      return String(await run('git', [...logArgs(), '--reverse', '-M', `refs/remotes/${remote}/${base}..${commit ?? `refs/heads/${branch}`}`], { ...(dir && { cwd: dir }), whole: true }));
    },
    // The same text as diff, in pieces of at most about `limit` characters cut at line boundaries (src/screen.mjs diffSplitter), for a
    // diff too long to read whole: the whole of it is read, never a tail. Each piece reads as a diff of its own.
    async diffChunks({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote, limit = 4 * 2 ** 20 }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      const pieces = [], split = diffSplitter(limit, p => pieces.push(p)), text = new StringDecoder('utf8');
      await run('git', [...logArgs(), '--reverse', '-M', `refs/remotes/${remote}/${base}..${commit ?? `refs/heads/${branch}`}`], { ...(dir && { cwd: dir }), onStdout: d => split.write(text.write(d)) });
      split.write(text.end());
      split.end();
      return pieces;
    },
    // Whether merging the branch would change the base: false when its tree adds nothing past the merge base (what the
    // pull request's file list shows) or already equals the base's tip (main already holds the work).
    async changed({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      const files = range => run('git', ['diff', '--name-only', range], dir ? { cwd: dir } : undefined).then(o => String(o).trim() !== '');
      const head = commit ?? `refs/heads/${branch}`, tip = `refs/remotes/${remote}/${base}`;
      if (!(await files(`${tip}...${head}`)) || !(await files(`${tip}..${head}`))) return false;
      // A commit whose change the base already holds is no change of this branch: a branch cut before the base's history was
      // rewritten carries the old copies of the base's own commits, under other ids. Only a commit with a change of its own counts.
      const own = await run('git', ['cherry', tip, head], dir ? { cwd: dir } : undefined);
      return String(own).split('\n').some(l => l.startsWith('+'));
    },
    // The paths the branch changes against the base (the pull request's file list): the build check reads whether one is a screen.
    async changedFiles({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      return String(await run('git', ['diff', '--name-only', `refs/remotes/${remote}/${base}...${commit ?? `refs/heads/${branch}`}`], dir ? { cwd: dir } : undefined)).split('\n').filter(Boolean);
    },
    // The paths the branch adds against the base (no changed or removed file): the build check that keeps review pictures out of the repository.
    async addedFiles({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      return String(await run('git', ['diff', '--name-only', '--diff-filter=A', `refs/remotes/${remote}/${base}...${commit ?? `refs/heads/${branch}`}`], dir ? { cwd: dir } : undefined)).split('\n').filter(Boolean);
    },
    // The new line numbers the branch changes in each Swift file ({ path: [n] }), for the build check that reads whether they are in a view.
    async changedLines({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      const out = String(await run('git', ['diff', '-U0', '--no-color', `refs/remotes/${remote}/${base}...${commit ?? `refs/heads/${branch}`}`, '--', '*.swift'], dir ? { cwd: dir } : undefined)), by = {};
      let at = null;
      for (const l of out.split('\n')) {
        if (l.startsWith('+++ ')) { at = l.startsWith('+++ b/') ? l.slice(6) : null; if (at) by[at] ??= []; continue; }
        const h = at && /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
        if (h) { const n = Number(h[1]), c = h[2] === undefined ? 1 : Number(h[2]); if (c === 0) by[at].push(n, n + 1); else for (let i = 0; i < c; i++) by[at].push(n + i); }
      }
      return by;
    },
    // A file's text on the branch, for the build check that reads whether a Swift file draws: null when it is not there.
    async fileAt({ branch, commit, path, cwd: dir = cwd }) {
      return run('git', ['show', `${commit ?? `refs/heads/${branch}`}:${path}`], dir ? { cwd: dir } : undefined).then(String, () => null);
    },
    async named(text, { base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote } = {}) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      return run('git', ['grep', '-q', '-F', '-e', text, `refs/remotes/${remote}/${base}`], dir ? { cwd: dir } : undefined).then(() => true, () => false);
    },
    async findPr(branch) {
      return (await json('pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,body', '--limit', '1'))?.[0] ?? null;
    },
    // What GitHub shows this repository got since a time (ms): new pull requests, issues, comments and releases, by whoever made them.
    // Each is { type, id, at, mark }; mark names what made it when it carries the factory's mark (a pull request on a factory branch,
    // a text with the factory's hidden mark), else '' (a person's write in a browser). Four small listings, newest first.
    async recentWrites(since, { prefix = 'of/' } = {}) {
      const iso = new Date(since).toISOString(), at = x => Date.parse(x), page = p => `${api}/${p}${p.includes('?') ? '&' : '?'}per_page=100`;
      const hidden = t => /<!-- outcome-factory:[^>]*-->/.test(t ?? '');
      const list = async p => (await json('api', page(p))) ?? [];
      const out = [];
      for (const p of await list('pulls?state=all&sort=created&direction=desc')) {
        if (at(p.created_at) < since) break;
        const head = p.head?.ref ?? '';
        out.push({ type: 'pr', id: p.number, at: at(p.created_at), mark: head.startsWith(prefix) || head.startsWith('review/') ? `branch ${head}` : '' });
      }
      for (const i of await list('issues?state=all&sort=created&direction=desc')) {
        if (at(i.created_at) < since) break;
        if (!i.pull_request) out.push({ type: 'issue', id: i.number, at: at(i.created_at), mark: hidden(i.body) ? 'a factory-marked issue' : '' });
      }
      for (const c of await list(`issues/comments?since=${iso}&sort=created&direction=desc`)) {
        if (at(c.created_at) >= since) out.push({ type: 'comment', id: c.id, at: at(c.created_at), mark: hidden(c.body) ? 'a factory-marked comment' : '' });
      }
      for (const r of await list('releases')) if (at(r.created_at) >= since) out.push({ type: 'release', id: r.id, at: at(r.created_at), mark: '' });
      return out;
    },
    async openPrs(prefix) {
      return ((await json('pr', 'list', '--state', 'open', '--json', 'number,headRefName', '--limit', '1000')) ?? [])
        .filter(p => p.headRefName.startsWith(prefix)).map(p => ({ number: p.number, head: p.headRefName }));
    },
    // Every open pull request, whoever pushed it: its head commit and base, and the status contexts its head already carries
    // (the screen's status sweep, src/engine.mjs, screens a head that lacks its context).
    async prHeads() {
      return ((await json('pr', 'list', '--state', 'open', '--json', 'number,headRefName,headRefOid,baseRefName,statusCheckRollup', '--limit', '1000')) ?? [])
        .map(p => ({ number: p.number, branch: p.headRefName, commit: p.headRefOid, base: p.baseRefName, contexts: (p.statusCheckRollup ?? []).map(c => c.context ?? c.name) }));
    },
    // One read of the pull requests of this repository (the open ones and the latest closed ones): for each number, a signature of
    // what a merge wait reacts to (its state, whether it conflicts or is behind, its head and the state of each check). The engine's
    // look compares it with the last one, so a wait that nothing changed starts no job (src/controller.mjs mergeLookTick).
    async prStates() {
      const list = (await json('pr', 'list', '--state', 'all', '--json', 'number,state,mergeable,mergeStateStatus,headRefOid,statusCheckRollup,autoMergeRequest', '--limit', '300')) ?? [];
      return list.map(p => ({ number: p.number, signature: JSON.stringify([p.state, p.mergeable, p.mergeStateStatus, p.headRefOid, !!p.autoMergeRequest, (p.statusCheckRollup ?? []).map(c => [c.name ?? c.context, c.status ?? c.state, c.conclusion ?? null])]) }));
    },
    // Fetch a pull request's head, also from a fork, so its commits can be read here.
    async fetchPr(number, { cwd: dir = cwd, remote = cfgRemote } = {}) {
      await run('git', ['fetch', '--quiet', remote, `+refs/pull/${number}/head:refs/remotes/${remote}/pull/${number}`], dir ? { cwd: dir } : undefined);
    },
    // Whether a pull request of any repository ("owner/name#7") is merged: true, false, or null when it cannot be read.
    async merged(ref) {
      const [slug, n] = String(ref).split('#');
      const p = await json('api', `repos/${slug}/pulls/${n}`);
      return typeof p?.merged === 'boolean' ? p.merged : null;
    },
    // Whether the pushed branch holds a change main lacks, in the files of its earlier merged pull request and of every commit after
    // that pull request's head. A compare that cannot be read is a transient fault: the step tries again and never ends as no change.
    async pushedDiffers(branch, base, merged) {
      const b = bare(base ?? baseName ?? 'HEAD', cfgRemote), opt = cwd ? { cwd } : undefined, at = `refs/remotes/${cfgRemote}/${branch}`;
      try {
        await fetchBase(b, cwd, cfgRemote);
        await run('git', ['fetch', '--quiet', cfgRemote, `+refs/heads/${branch}:${at}`], opt);
        const later = merged.headRefOid ? String(await run('git', ['diff', '--name-only', `${merged.headRefOid}...${at}`], opt)).split('\n').filter(Boolean) : [];
        const files = [...new Set([...(merged.files ?? []).map(f => f.path), ...later])];
        // The paths go in batches under a byte cap (a branch of thousands of files overflows one command line: E2BIG), each as a
        // literal name, and the first batch that differs ends the compare.
        const batches = [[]];
        let size = 0;
        for (const f of files) {
          const p = `:(literal)${f}`;
          if (size + p.length + 1 > PATH_BATCH_BYTES && batches.at(-1).length) { batches.push([]); size = 0; }
          batches.at(-1).push(p); size += p.length + 1;
        }
        for (const part of batches) {
          const same = await run('git', ['diff', '--quiet', `refs/remotes/${cfgRemote}/${b}`, at, '--', ...part], opt).then(() => true, e => { if (e?.code === 1) return false; throw e; });
          if (!same) return true;
        }
        return false;
      } catch (e) { throw Object.assign(new Error(`the pushed branch ${branch} could not be compared with ${b}: ${String(e?.message ?? e).slice(0, 200)}`), { kind: 'transient' }); }
    },
    async closePr(number, comment) { await put('pr.close', `close:${number}`, () => gh('pr', 'close', String(number), '--comment', comment)); },
    // turnTaken: the caller took the turn for the new pull request already (src/steps.mjs holds it before its note work).
    async openPr({ branch, title, body, base, turnTaken = false }) {
      const open = await this.findPr(branch);
      // A fix round writes its own note (a shorter sentence, other steps): the open pull request's body takes it, since the
      // gate checks the body, not the branch. Kept as it was, the gate fails on the old note after every fix round.
      if (open && body != null && open.body != null && open.body !== body) await put('pr.edit', `edit:${open.number}`, () => gh('pr', 'edit', String(open.number), '--body', body));
      if (open) return open.url;
      // A branch that was squash merged and then took main into itself still has commits main lacks, so GitHub never says
      // "No commits between". When the files its merged pull request changed, and the files of every later commit, read the same on
      // the pushed branch as on the base, the work is on main. The pushed branch is fetched and compared, never the local ref: a run
      // on another machine pushes from there, and the local ref can be the old state of an earlier pull request.
      const merged = (await json('pr', 'list', '--head', branch, '--state', 'merged', '--json', 'files,headRefOid', '--limit', '1'))?.[0];
      if (merged?.files?.length && !(await this.pushedDiffers(branch, base, merged))) return NO_CHANGE;
      // A branch with no commits past the base: the work is already on main. Not a failure; there is nothing to merge.
      let out;
      try { out = await put('pr.new', `new:${branch}`, () => gh('pr', 'create', '--head', branch, '--title', title, '--body', body, ...((base ?? baseName) ? ['--base', base ?? baseName] : [])), { taken: turnTaken }); }
      catch (e) {
        if (!/No commits between/i.test(String(e.message ?? e))) throw e;
        // A pull request for the branch that merged while the run was between steps (a CI fix pushed, then auto-merge fired
        // and deleted the branch): main holds the work, and the run ends done.
        const prior = (await json('pr', 'list', '--head', branch, '--state', 'merged', '--json', 'number,files,headRefOid', '--limit', '1'))?.[0];
        if (prior && !(await this.pushedDiffers(branch, base, prior))) return NO_CHANGE;
        // Only a branch that reached this repository and holds nothing new is "no change". A branch missing here
        // means the push went to another repository (origin's push URL differs), and its work would be lost.
        const there = repo ? (await run('git', ['ls-remote', `https://github.com/${repo}.git`, `refs/heads/${branch}`], cwd ? { cwd } : undefined)).trim() : 'unknown';
        if (!there) throw new Error(`branch ${branch} is not in ${repo}: the push went elsewhere; check origin's push URL against adapters.github`);
        return NO_CHANGE;
      }
      return out.trim().split('\n').at(-1);
    },
    // The pull request in no host's words, so another host could fit; state is 'open', 'merged' or 'closed'.
    async pr(number) {
      const p = await prView(number, 'state,mergeable,mergeStateStatus,statusCheckRollup,headRefName,headRefOid,baseRefName,autoMergeRequest,changedFiles');
      if (!p) return p;
      const rollup = await gated(p.statusCheckRollup, p.baseRefName);
      const { failing, pending } = summarizeChecks(rollup);
      // A required check with no entry at the head never started: it is in neither list, so the wait names it here.
      const seen = new Set((p.statusCheckRollup ?? []).map(c => c.name ?? c.context));
      const missing = (await requiredChecks(p.baseRefName)).filter(n => !seen.has(n));
      return { state: String(p.state).toLowerCase(), conflicting: p.mergeable === 'CONFLICTING', behind: p.mergeStateStatus === 'BEHIND',
        checks: { failing, pending, ...(missing.length && { missing }), cancelled: [...new Set(cancelledOf(failing.length ? newest(p.statusCheckRollup) : rollup))] }, branch: p.headRefName, head: p.headRefOid,
        // Whether the host still holds an armed merge, and how many files differ from the base: undefined when the host did not say.
        ...('autoMergeRequest' in p && { armed: !!p.autoMergeRequest }), ...(Number.isInteger(p.changedFiles) && { changed: p.changedFiles }) };
    },
    // The first file of the pull request that main changed since the main commit the branch holds (the one its checks ran on, at the
    // latest): { file, pr } with pr the number of the pull request that changed it (null when the commit names none), or null when
    // no file is shared. Files under docs/changes/ never count: each change adds its own. A compare that cannot be read throws.
    async mainClash(number) {
      const p = await prView(number, 'baseRefName,headRefOid');
      if (!p?.headRefOid) throw new Error(`pull request ${number} could not be read`);
      const mine = new Set(await this.files(number));
      const cmp = await json('api', `${api}/compare/${p.headRefOid}...${p.baseRefName}`);
      if (!cmp || !Array.isArray(cmp.files)) throw new Error(`main could not be compared with pull request ${number}`);
      const counts = f => !String(f ?? '').startsWith('docs/changes/');
      const hit = cmp.files.find(f => (counts(f.filename) && mine.has(f.filename)) || (f.previous_filename && counts(f.previous_filename) && mine.has(f.previous_filename)));
      // A compare cuts its file list at 300: past that the shared files cannot be told, so the pull request is tested again.
      if (!hit) return cmp.files.length >= 300 ? { file: 'more than 300 files', pr: null } : null;
      let pr = null;
      for (const c of [...(cmp.commits ?? [])].reverse()) {
        const files = (await json('api', `${api}/commits/${c.sha}`).catch(() => null))?.files ?? [];
        if (files.some(f => f.filename === hit.filename || f.previous_filename === hit.filename)) { pr = Number(/\(#(\d+)\)/.exec(String(c.commit?.message ?? '').split('\n')[0])?.[1]) || null; break; }
      }
      return { file: hit.filename, pr };
    },
    // True when the pull request's branch lacks commits of its base: a red check on it may be one the base has fixed since.
    async behindBase(number) {
      const p = await prView(number, 'baseRefName,headRefOid');
      return p ? (((await json('api', `${api}/compare/${p.baseRefName}...${p.headRefOid}`))?.behind_by) ?? 0) > 0 : false;
    },
    // The pull request as the host shows it, raw: the app's CI line reads it ({ url, state, mergeStateStatus, statusCheckRollup }).
    async view(number) { return prView(number, 'url,state,mergeStateStatus,statusCheckRollup'); },
    // The state that holds a merged pull request: its merge commit, and the oldest released version that holds it (null when no
    // release holds it yet, or the release read fails). Null when the pull request has no merge commit.
    async mergedIn(number) {
      const commit = await mergeCommit(number);
      if (!commit) return null;
      let version = null;
      try { version = await releaseOf(commit); } catch { /* no version yet: the merge commit stands, and a later look asks again */ }
      return { commit, version };
    },
    releaseOf,
    mergeCommit,
    // Whether `ref` holds commit `sha` (it is that commit or comes after it), and the time a commit was made: the close step of page
    // work reads them (src/page-source.mjs).
    holds,
    // One REST read by its path (the same pooled read as the others): `outcome-factory releases check --shipped`.
    async read(path) { return json('api', path); },
    async readText(path) { return gh('api', path, '-H', 'Accept: application/vnd.github.raw'); },
    async commitTime(sha) { return (await json('api', `${api}/commits/${sha}`))?.commit?.committer?.date ?? null; },
    // The paths a pull request changes: a watch's fix that changes a screen waits for the owner's look (src/steps.mjs).
    async files(number) {
      if (lend) return ((await json('api', `${api}/pulls/${number}/files?per_page=100`)) ?? []).map(f => f.filename);
      try { return ((await json('pr', 'view', String(number), '--json', 'files'))?.files ?? []).map(f => f.path); }
      catch (e) { if (!(e?.rateLimited || isRateFault(e))) throw e; return ((await json('api', `${api}/pulls/${number}/files?per_page=100`)) ?? []).map(f => f.filename); }
    },
    // Start the release workflow on the base branch now (releaseWorkflow, else release.yml): a watch's merged fix that no release
    // holds yet (src/watch.mjs).
    async startRelease({ workflow = releaseWorkflow ?? 'release.yml' } = {}) { await put('workflow.run', `workflow:${workflow}`, () => gh('workflow', 'run', workflow, ...(baseName ? ['--ref', baseName] : []))); },
    // What decides whether a leftover branch may go (src/leftover-branches.mjs): its tip on the remote and every pull request that had it as head.
    async branchFacts(branch) {
      let tip = null;
      try { tip = (await json('api', `${api}/git/ref/heads/${branch}`))?.object?.sha ?? null; }
      catch (e) { if (!/HTTP 404|Not Found/i.test(String(e.message))) throw e; }
      const prs = ((await json('pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,state,headRefOid', '--limit', '30')) ?? [])
        .map(p => ({ number: p.number, state: p.state, head: p.headRefOid }));
      return { tip, prs };
    },
    async deleteBranch(branch) {
      // A branch that is already gone takes no turn: one read tells, and only a branch that is there is deleted.
      try { await json('api', `${api}/git/ref/heads/${branch}`); }
      catch (e) { if (/HTTP 404|Not Found/i.test(String(e.message))) return; throw e; }
      try { await put('branch.delete', `delete:${branch}`, () => gh('api', '-X', 'DELETE', `${api}/git/refs/heads/${branch}`)); }
      catch (e) { if (!/reference does not exist|HTTP 422|HTTP 404/i.test(String(e.message))) throw e; }
    },
    // The required check on the base branch (src/main-red.mjs). `slug` names the repository for the one place that holds a hub per repository.
    slug: repo,
    setCleared(c) { clearedMain = c?.sha ? { sha: c.sha, id: c.id ?? null } : null; },
    requiredCheck,
    requiredChecks,
    requiredRead,
    // The newest finished result of the required checks on the base branch: the commits from the tip, newest first (at most 20), and the
    // first whose checks have finished and not been cancelled decides. A failed check decides at once; passed needs every check passed.
    // A commit whose run still waits or runs, or ended cancelled, is passed over. Null when none of the 20 has a result.
    // { sha, base, tip, conclusion, run, id, url }: `id` is the check run, which differs for each rerun.
    async mainRun() {
      const names = await requiredChecks();
      if (!names.length) return null;
      const base = baseName ?? (await json('api', api))?.default_branch;
      return base ? newestResult(base, names) : null;
    },
    // One read of this repository's REST API (a path after /repos/<repo>/), through the same pooled read path as every other read here.
    async rest(path) { return json('api', `${api}/${path}`); },
    // The answer of the workflow culprit.yml for a failed commit (src/main-red.mjs): the newest finished run named `culprit of <sha>`,
    // as { failed, culprit, pull, check, url, pr }, or { none: true, url } when that run ended with no answer; null when there is no such
    // workflow, no finished run yet or no annotation. `pr` is { number, title, branch } of the culprit commit's pull request, when found.
    // A run that is not a success gives no answer; a read that fails is the caller's to catch.
    async culpritAnswer(sha) {
      let runs;
      try { runs = (await json('api', `${api}/actions/workflows/culprit.yml/runs?status=completed&per_page=100`))?.workflow_runs ?? []; }
      catch (e) { if (/HTTP 404|Not Found/i.test(String(e?.message))) return null; throw e; }
      const run = runs.filter(r => r.display_title === `culprit of ${sha}`).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
      if (!run) return null;
      const url = run.html_url;
      if (run.conclusion !== 'success') return { none: true, url };
      const job = ((await json('api', `${api}/actions/runs/${run.id}/jobs?per_page=100&filter=latest`))?.jobs ?? []).find(j => j.name === 'culprit');
      if (!job) return { none: true, url };
      let a = null;
      try { a = JSON.parse(((await json('api', `${api}/check-runs/${job.id}/annotations`)) ?? []).find(n => n.title === 'broken-by')?.message ?? 'null'); } catch { a = null; }
      if (!a || a.failed !== sha) return null;
      let pr = null;
      if (/^[0-9a-f]{40}$/.test(String(a.culprit))) {
        try { const p = ((await json('api', `${api}/commits/${a.culprit}/pulls`)) ?? [])[0]; if (p) pr = { number: p.number, title: p.title, branch: p.head?.ref ?? null }; } catch { /* the pull request is named by its number only */ }
      }
      return { failed: a.failed, culprit: a.culprit, pull: a.pull ?? pr?.number ?? null, check: a.check ?? '', url, pr };
    },
    // Runs again the failed jobs of one run (the same call a pull request's checks use).
    async rerunMain(run) { await rerunRun(String(run)); },
    // The failing tests and the last lines of the log of one run, as { tests: [name], log }. A log that cannot be read gives less, never a fault.
    async runFailures(run) {
      let text = '';
      try { text = String(await gh('run', 'view', String(run), '--log-failed')); } catch { /* the log is not there */ }
      return { tests: dedupeTests(failedTestsIn(text)).map(t => t.name).filter(Boolean).slice(0, 20), log: failedLogTail(text) };
    },
    // The newest commit before `from` on the base branch whose required check passed (null when none of the last 20 did).
    async lastPassed(from) {
      const names = await requiredChecks();
      if (!names.length) return null;
      const list = (await json('api', `${api}/commits?sha=${from}&per_page=20`)) ?? [];
      for (const c of list.slice(1)) {
        let all = true;
        for (const name of names) {
          const runs = (await json('api', `${api}/commits/${c.sha}/check-runs?check_name=${encodeURIComponent(name)}&per_page=100`))?.check_runs ?? [];
          if (!runs.some(r => String(r.conclusion).toLowerCase() === 'success')) { all = false; break; }
        }
        if (all) return c.sha;
      }
      return null;
    },
    // Each merge after `pass` up to `fail`, as [{ number, title, branch, sha }] (at most 30), found by the pull requests of each commit.
    async mergesSince(pass, fail) {
      const commits = ((await json('api', `${api}/compare/${pass}...${fail}`))?.commits ?? []).slice(-30);
      const out = [];
      for (const c of commits) {
        const pr = ((await json('api', `${api}/commits/${c.sha}/pulls`)) ?? [])[0];
        out.push({ sha: c.sha, number: pr?.number ?? null, title: pr?.title ?? String(c.commit?.message ?? '').split('\n')[0], branch: pr?.head?.ref ?? null });
      }
      return out;
    },
    async checks(number) {
      const rollup = await rollupOf(number);
      const sum = summarizeChecks(rollup);
      for (const c of rollup ?? []) {
        const id = sum.failing.includes(c.name ?? c.context) && checkRunId(c.detailsUrl);
        const notes = id ? await json('api', `${api}/check-runs/${id}/annotations`) : [];
        const refusal = (notes ?? []).find(a => BILLING.test(a.message));
        if (refusal) throw Object.assign(new Error(`GitHub refused to run ${c.name}: ${refusal.message}`), { kind: 'billing', budget: true });
      }
      return sum;
    },
    // The failing tests named in the logs of the failed jobs, as [{ name, file }]: at most 3 runs are read, and a read that
    // fails is skipped, so the answer is only ever shorter (owner, 2026-12-10).
    async failedTests(number) {
      const rollup = await rollupOf(number);
      const { failing } = summarizeChecks(rollup);
      const ids = [...new Set((rollup ?? []).filter(c => failing.includes(c.name ?? c.context)).map(c => runIdOf(c.detailsUrl)).filter(Boolean))].slice(0, 3);
      const found = [];
      for (const id of ids) { try { found.push(...failedTestsIn(await gh('run', 'view', id, '--log-failed'))); } catch { /* the log is not there: the redo goes without names */ } }
      return dedupeTests(found);
    },
    // The last lines of each failed job's log, for the fix round's prompt (OSS-3372): at most 3 runs are read, a read that fails
    // is skipped, so the answer is only ever shorter, and '' when no log can be read.
    async failedLog(number) {
      const rollup = await rollupOf(number);
      const { failing } = summarizeChecks(rollup);
      const ids = [...new Set((rollup ?? []).filter(c => failing.includes(c.name ?? c.context)).map(c => runIdOf(c.detailsUrl)).filter(Boolean))].slice(0, 3);
      const logs = [];
      for (const id of ids) { try { logs.push(await gh('run', 'view', id, '--log-failed')); } catch { /* the log is not there: the round goes without it */ } }
      let text = failedLogTail(logs.join('\n'));
      // A job the host stopped at its time limit leaves no failed-step log: its annotation is then the only cause, and the round
      // is told that a command hangs, so it hunts the hang and never sends the same branch again.
      if (!logs.some(l => String(l ?? '').trim())) {
        const cut = [];
        for (const c of rollup ?? []) {
          const id = failing.includes(c.name ?? c.context) && checkRunId(c.detailsUrl);
          if (!id) continue;
          try {
            const notes = ((await json('api', `${api}/check-runs/${id}/annotations`)) ?? []).map(a => String(a?.message ?? '')).filter(m => TIME_LIMIT.test(m));
            if (notes.length) cut.push(`== ${c.name ?? c.context}\n${[...new Set(notes)].join('\n').slice(0, 300)}\n${HANG_HINT}`);
          } catch { /* no annotations: the round goes without them */ }
        }
        text = cut.join('\n');
      }
      return text;
    },
    async rerunFailed(number) {
      const rollup = await rollupOf(number);
      const { failing } = summarizeChecks(rollup);
      const runs = new Set((rollup ?? []).filter(c => failing.includes(c.name ?? c.context)).map(c => runIdOf(c.detailsUrl)).filter(Boolean));
      for (const id of runs) await rerunRun(id);
    },
    async ciUsage(number) {
      const head = (await prView(number, 'headRefOid'))?.headRefOid;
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
    async deploy(number) {
      if (!deploy) return null;
      const sha = (await prView(number, 'mergeCommit'))?.mergeCommit?.oid;
      const list = sha ? (await json('api', `${api}/deployments?sha=${sha}&environment=${deploy}`)) ?? [] : [];
      const states = [];
      for (const d of list) states.push((await json('api', `${api}/deployments/${d.id}/statuses?per_page=1`))?.[0]?.state);
      if (states.some(x => x === 'failure' || x === 'error')) return 'failure';
      return states.length && states.every(x => x === 'success') ? 'success' : 'pending';
    },
    // Merges only the head the engine pushed: never a fork's pull request, never a head that moved past the local
    // branch tip, and GitHub itself refuses the merge if the head moves after this read (--match-head-commit).
    async merge(number, { auto = false, method, repair = false } = {}) {
      method ??= (await allowed())[0];
      const p = await prView(number, 'title,state,headRefName,headRefOid,baseRefName,isCrossRepository,changedFiles,files,statusCheckRollup');
      const refuse = (why, more = { kind: 'refused' }) => { throw Object.assign(new Error(`pull request ${number} not merged: ${why}`), more); };
      if (p?.state === 'MERGED') return 'merged';
      if (p?.state === 'CLOSED') refuse('it is closed');
      if (p?.isCrossRepository) refuse('it comes from a fork');
      // A pull request with no changed file merges nothing: it repeats work main already holds.
      if (p?.changedFiles === 0) refuse('it changes no files');
      let ours = String(await run('git', ['rev-parse', '--verify', `refs/heads/${p?.headRefName}`], cwd ? { cwd } : undefined).catch(() => '')).trim();
      // A pull request brought up to date (updateBranch) has GitHub's merge of the base as its head: that head is ours too.
      if (ours && p?.headRefOid && ours !== p.headRefOid && (await updatedFrom(ours, p.headRefOid, p.baseRefName) || await rebasedFrom(ours, p.headRefOid, p.baseRefName) || await updatedAfterRebase(ours, p.headRefOid, p.baseRefName))) ours = p.headRefOid;
      // The pictures commit of a step on another machine (./agent/remote.mjs) is lifted off the branch when the engine fetches it. One
      // still on top (that fetch came after this pull request was opened, or its push back was lost) is no foreign commit: the branch
      // goes back to the engine's own tip, and the merge waits for the checks of that head.
      if (ours && p?.headRefOid && ours !== p.headRefOid && await picturesOnTop(ours, p)) refuse(`its head ${p.headRefOid} held only the pictures of a step on top of the engine's push: the branch is back on the commit under them, and the merge waits for its checks`, { kind: 'transient', notGreen: true });
      if (!ours || ours !== p?.headRefOid) refuse(`its head ${p?.headRefOid} is not the commit the engine pushed (${ours || 'none'})`, { kind: 'refused', faultCause: 'head-moved' });
      // Held while the required check's newest run on the base branch failed: a merge would land on a red main. With no required
      // check named, a red test check on the base branch holds it the same way.
      const names = await requiredChecks(p?.baseRefName);
      if (p?.baseRefName && !repair) {
        if (!names.length) {
          const last = new Map();
          for (const r of (await spentAsNone(() => json('api', `${api}/commits/${p.baseRefName}/check-runs?per_page=100`)))?.check_runs ?? []) if (r?.name && /test/i.test(r.name) && !(last.get(r.name)?.id > r.id)) last.set(r.name, r);
          for (const [name, r] of last) if (String(r.status).toLowerCase() === 'completed' && !PASSED_RUN.has(String(r.conclusion).toLowerCase()) && String(r.conclusion).toLowerCase() !== 'cancelled')
            refuse(`${name} is red on ${p.baseRefName}`, { kind: 'transient', mainRed: true });
        } else {
          const now = await newestResult(p.baseRefName, names);
          if (now && !PASSED_RUN.has(now.conclusion)) refuse(`${now.name ?? names.join(', ')} is red on ${p.baseRefName}`, { kind: 'transient', mainRed: true });
        }
      }
      // Held until every check of the head has reported and passed, and every workflow GitHub started for it has finished. With no
      // branch protection GitHub merges at once on any merge call (gh's --auto included), and right after a push the head has no
      // check yet: an empty list is not green while the head holds a workflow that runs on pull requests, or a required check is
      // named; and another check that passed does not stand for a workflow whose run has not started. A workflow with no run 3
      // minutes after this adapter first saw the head is taken as left out by its path filter.
      const rollup = p?.statusCheckRollup ?? [];
      const { state } = summarizeChecks(await gated(rollup, p?.baseRefName, true));
      const unreportedNames = names.filter(n => !rollup.some(c => (c.name ?? c.context) === n)), unreported = unreportedNames.length > 0;
      let waiting = rollup.some(c => classify(c) === 'pending');
      const expected = await prWorkflows(ours);
      if (firstSeen.size > 500) firstSeen.clear();
      const seenKey = `${repo}@${ours}`;
      if (!firstSeen.has(seenKey)) firstSeen.set(seenKey, Date.now());
      let missing = false, runRed = false;
      if (expected.length) {
        const runs = await runsOf(ours);
        if (runs) {
          for (const r of runs.values()) {
            if (String(r.status).toLowerCase() !== 'completed') waiting = true;
            else if (!PASSED_RUN.has(String(r.conclusion).toLowerCase()) && String(r.conclusion).toLowerCase() !== 'cancelled') runRed = true;
          }
          // The head's own first run is the clock when there is one: the engine restarts after each of its merges and a map held in memory
          // starts the 3 minutes again, so a path-filtered workflow would hold a merge for ever on a restart that came every few minutes.
          const started = Math.min(...[...runs.values()].map(r => Date.parse(r.created_at)).filter(Number.isFinite), firstSeen.get(seenKey));
          missing = expected.some(f => !runs.has(f)) && Date.now() - started < MISSING_RUN_MS;
        } else missing = state === 'none';
      }
      // A check the host does not require, finished red (not cancelled), holds the merge for good: the wait sends the build back to fix it (OSS-5099).
      const redNames = summarizeChecks(await gated(rollup, p?.baseRefName, true)).failing.filter(n => names.length && !names.includes(n) && rollup.some(c => (c.name ?? c.context) === n && String(c.conclusion ?? c.state).toLowerCase() !== 'cancelled'));
      if (!waiting && !missing && !unreported && state === 'fail' && redNames.length)
        refuse(`the checks of ${ours} are fail`, { kind: 'transient', notGreen: true, failing: redNames, head: ours });
      if (waiting || missing || runRed || unreported || (state === 'none' ? names.length > 0 : state !== 'pass'))
        refuse(`the checks of ${ours} ${state === 'none' || missing || unreported ? `have not reported yet${unreported ? ` (required: ${unreportedNames.join(', ')})` : ''}` : waiting ? 'still run' : `are ${runRed && state === 'pass' ? 'failing' : state}`}`, { kind: 'transient', notGreen: true });
      // A squash commit is the title and number only: GitHub's default message adds the pull request text and every
      // commit message, which can carry a tracker id into a public history.
      const msg = method === 'squash' ? ['--subject', p.title ? `${p.title} (#${number})` : `Pull request #${number}`, '--body', ''] : [];
      try {
        return await put('pr.merge', `merge:${number}:${auto ? 'auto' : method}`, async () => {
        try { await ghMerge(['pr', 'merge', String(number), ...(auto ? ['--auto'] : []), `--${method}`, '--match-head-commit', ours, ...msg], { workflows: touchesWorkflows(p?.files) }); }
        catch (e) {
          // The login's GraphQL budget is spent: the checks above were read and are green, so the merge is made over REST, with the
          // same method, head and squash message. GitHub refuses it when the head moved (sha) just as it does with --match-head-commit.
          if (auto || !(e?.rateLimited || isRateFault(e))) throw e;
          await gh('api', '-X', 'PUT', `${api}/pulls/${number}/merge`, '-f', `merge_method=${method}`, '-f', `sha=${ours}`,
            ...(method === 'squash' ? ['-f', `commit_title=${p.title ? `${p.title} (#${number})` : `Pull request #${number}`}`, '-f', 'commit_message='] : []));
          return 'merged';
        }
        return auto ? 'armed' : 'merged';
        });
      } catch (e) {
        // A refusal of this one merge holds this ticket only; a branch GitHub cannot rebase is marked for squashOrBack.
        if (isMergeRefusal(e) && !isServerFault(e) && !isRateFault(e) && !NOT_ALLOWED.test(String(e.message))) Object.assign(e, { kind: 'refused', ...(NO_REBASE_TEXT.test(String(e.message)) && { noRebase: true, pr: number, head: ours, title: p.title }) });
        throw e;
      }
    },
    // A branch GitHub cannot rebase (it holds a merge commit) merges by squash when the repository allows it and squash was not
    // tried yet; otherwise the refusal stands, and the runner sends the build back once to make it one commit on main (src/diagnose.mjs).
    async squashOrBack(number, e, tried, opts = {}) {
      if (!e?.noRebase || tried.has('squash') || !(await allowed()).includes('squash')) throw e;
      tried.add('squash');
      try { return await this.merge(number, { ...opts, method: 'squash' }); }
      catch (e2) { if (NOT_ALLOWED.test(String(e2.message))) throw e; throw e2; }
    },
    // Arms auto-merge, trying each method the repository allows in turn: a ruleset can refuse one the flags allow.
    // Without auto-merge it merges now when the checks pass, or answers MERGE_LATER while they run. A conflict or a
    // red main also answers MERGE_LATER: the merged wait looks again (and sends a conflict back to rebase).
    async armMerge(number, method, { repair = false } = {}) {
      // A conflict, or a race with another merge (the base moved): the merged wait looks again and retries.
      const conflict = m => /not mergeable|cannot be cleanly created|base branch was modified/i.test(m);
      let last;
      const tried = new Set();
      for (const m of method ? [method] : await allowed()) {
        tried.add(m);
        try { return await this.merge(number, { auto: true, method: m, repair }); }
        catch (e) {
          last = e;
          const msg = String(e.message);
          if (isRateFault(e)) throw e;
          if (e.mainRed || e.notGreen) return MERGE_LATER;
          if (NOT_ALLOWED.test(msg)) continue;
          if (e.noRebase) return this.squashOrBack(number, e, tried, { auto: true });
          if (conflict(msg)) return MERGE_LATER;
          if (!/auto.?merge/i.test(msg)) throw e;
          const { state, failing } = await this.checks(number);
          if (state === 'pending') return MERGE_LATER;
          if (state !== 'pass' && state !== 'none') throw new Error(`auto-merge not allowed and checks are ${state}${failing.length ? `: ${failing.join(', ')}` : ''}`);
          try { return await this.merge(number, { method: m, repair }); }
          catch (e2) {
            last = e2;
            if (e2.notGreen) return MERGE_LATER;
            if (NOT_ALLOWED.test(String(e2.message))) continue;
            if (e2.noRebase) return this.squashOrBack(number, e2, tried);
            if (conflict(String(e2.message))) return MERGE_LATER;
            throw e2;
          }
        }
      }
      throw last;
    },
    // Merges now a pull request the host calls ready, with the same checks as merge(): each method the repository allows
    // in turn. Answers 'merged', or in words why it is not ready.
    async mergeIfReady(number, { repair = false } = {}) {
      const p = await prView(number, 'mergeStateStatus');
      // UNSTABLE: a check the host does not require failed; merge() reads whether it counts (red on main too, or not).
      if (!['CLEAN', 'UNSTABLE'].includes(p?.mergeStateStatus)) return `the host says ${String(p?.mergeStateStatus ?? 'nothing').toLowerCase()}`;
      let last;
      const tried = new Set();
      for (const m of await allowed()) {
        tried.add(m);
        try { return await this.merge(number, { method: m, repair }); }
        catch (e) {
          last = e;
          if (e.notGreen && e.failing?.length) throw Object.assign(new Error(`checks failed on pull request ${number}: ${e.failing.join(', ')}`), { checksFailed: true, kind: 'checks-failed', pr: number, head: e.head, failing: e.failing, failedTests: [], failedLog: '' });
          if (e.notGreen) return e.message;
          if (e.noRebase) return this.squashOrBack(number, e, tried);
          if (isRateFault(e) || !NOT_ALLOWED.test(String(e.message))) throw e;
        }
      }
      throw last;
    },
    async rerun(detailsUrl) {
      const id = runIdOf(String(detailsUrl));
      if (id) await rerunRun(id);
    },
    async disarmMerge(number) {
      try { const pr = await this.pr(number); if (pr?.state && pr.state !== 'open') return; } catch { /* read failed: try the disarm itself */ }
      await put('pr.merge', `disarm:${number}`, () => ghMerge(['pr', 'merge', String(number), '--disable-auto']));
    },
    // Where only rebase merges are allowed, a merge commit would make the branch one GitHub cannot merge: the update rebases.
    // Over REST: `gh pr update-branch` is a GraphQL write, and fails when only that budget is spent. The merge token goes first.
    async updateBranch(number) {
      const workflows = lendMerge ? touchesWorkflows(await this.files(number).catch(() => [])) : false;
      const rebase = await this.rebaseOnly();
      await put('pr.update', `update:${number}`, () => ghMerge(['api', '-X', 'PUT', `${api}/pulls/${number}/update-branch`, ...(rebase ? ['-f', 'update_method=rebase'] : [])], { workflows }));
    },
    // True when the repository allows rebase merges and no other method: a branch brought up to date then never holds a merge commit.
    // A read that fails is no answer: false, so the branch is merged as before.
    async rebaseOnly() {
      try { const m = await allowed(); return m.length === 1 && m[0] === 'rebase'; } catch { return false; }
    },
    // The base branch tip on the remote, as git ls-remote reads it; null when the branch is not there (deleted).
    directPaths: directPaths?.length ? directPaths : null,
    async baseHead() {
      const b = bare(baseName ?? 'HEAD', cfgRemote);
      const out = String(await run('git', ['ls-remote', cfgRemote, b === 'HEAD' ? 'HEAD' : `refs/heads/${b}`], cwd ? { cwd } : undefined)).trim();
      return out.split(/\s+/)[0] || null;
    },
    // The commits that moved the base from `from` to `to` without a merged pull request: a direct push. A move that is no
    // fast-forward (a force-push) or a deleted base is stray as a whole. GitHub links a merge commit to its pull request some
    // seconds after the merge (live, 2026-12-19: a pull request merged at 09:18:26, its commit read with none at 09:18:28), so a
    // commit whose first line names a pull request that merged as this very commit is no push either.
    // `directPaths` (the repository setting) names the paths a timed job may push straight to the base: a commit that changes only
    // files under them is no stray push, unless it is one of `own`, the step's own commits.
    async strayOnBase(from, to, { own = [] } = {}) {
      if (!to) return [from];
      const c = await json('api', `${api}/compare/${from}...${to}`);
      if (c?.status !== 'ahead') return [to];
      const stray = [];
      // The merged pull requests read once, newest first: a merge commit is named in its pull request the moment it merges, while
      // the commit's own pull request list, and a message that names the number (a rebase merge keeps the commit's own message), may not say so.
      let closed;
      const mergedAs = async sha => (closed ??= (await json('api', `${api}/pulls?state=closed&sort=updated&direction=desc&per_page=50`).catch(() => null)) ?? []).some(p => p?.merged_at && p.merge_commit_sha === sha);
      const held = async ({ sha, commit }) => {
        if (directPaths?.length && !own.includes(sha)) {
          const files = (await json('api', `${api}/commits/${sha}`).catch(() => null))?.files;
          if (files?.length && files.every(f => [f.filename, f.previous_filename].filter(Boolean).every(n => directPaths.some(d => n === d || n.startsWith(d.endsWith('/') ? d : `${d}/`))))) return true;
        }
        const prs = (await json('api', `${api}/commits/${sha}/pulls`)) ?? [];
        if (prs.some(p => p?.merged_at)) return true;
        const named = /\(#(\d+)\)$|^Merge pull request #(\d+) /.exec(String(commit?.message ?? '').split('\n')[0].trim());
        const pr = named && await json('api', `${api}/pulls/${named[1] ?? named[2]}`).catch(() => null);
        return !!((pr?.merged_at && pr.merge_commit_sha === sha) || (await mergedAs(sha)));
      };
      let loose = [];
      for (const k of c.commits ?? []) if (!(await held(k))) loose.push(k);
      // A pull request merged by rebase is linked to its first commits late (live, 2026-12-24: AST-3623 failed with base-moved for one):
      // the commits left over are read once more after a short wait, and only those still held by no merged pull request are stray.
      if (loose.length && settleMs > 0) {
        await new Promise(r => setTimeout(r, settleMs));
        closed = undefined;
        const again = [];
        for (const k of loose) if (!(await held(k))) again.push(k);
        loose = again;
      }
      for (const k of loose) stray.push(k.sha);
      // A rebase merge of a pull request with several commits writes each as a new commit; only the last is the pull request's
      // merge commit, and GitHub may not link the earlier ones yet. A stray commit whose first line is one of the commits of a
      // pull request that merged as another commit of this same move is that merge's own, no push.
      if (stray.length) {
        const inRange = new Map((c.commits ?? []).map(x => [x.sha, x]));
        const merged = ((await mergedAs(null), closed) ?? []).filter(p => p?.merged_at && inRange.has(p.merge_commit_sha));
        const subjects = new Set();
        for (const p of merged) for (const x of (await json('api', `${api}/pulls/${p.number}/commits?per_page=100`).catch(() => null)) ?? [])
          subjects.add(String(x?.commit?.message ?? '').split('\n')[0].trim());
        return stray.filter(sha => { const t = String(inRange.get(sha)?.commit?.message ?? '').split('\n')[0].trim(); return !t || !subjects.has(t); });
      }
      return stray;
    },
    // The commits the worktree at `dir` holds above `from`: the step's own, whatever else the base got.
    async ownCommits(dir, from) {
      try { return String(await run('git', ['rev-list', '--first-parent', `${from}..HEAD`], { cwd: dir })).split('\n').filter(Boolean); } catch { return []; }
    },
    async recentMerges(paths, { days = 14, now = Date.now() } = {}) {
      if (!paths?.length) return [];
      const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
      const prs = await json('pr', 'list', '--state', 'merged', '--search', `merged:>=${since}`, '--json', 'number,title,files', '--limit', '100');
      const hit = f => paths.some(p => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`));
      return (prs ?? []).filter(pr => pr.files?.some(f => hit(f.path))).map(({ number, title }) => ({ number, title }));
    },
    async release({ tag, title = tag, notes, target }) {
      try { return (await json('release', 'view', tag, '--json', 'url')).url; }
      catch (e) { if (isRateFault(e) || e.rateLimited) throw e; }
      const out = await put('release.create', `release:${tag}`, () => gh('release', 'create', tag, '--title', title, ...(notes ? ['--notes', notes] : ['--generate-notes']), ...(target ? ['--target', target] : [])));
      return out.trim().split('\n').at(-1);
    },
  };
}

// The failing tests in a CI log: node:test's "✖ name" lines (its "failing tests:" block names the file in "test at path:1:1"),
// TAP "not ok N - name", and "FAIL path" lines. The host's "job<TAB>step<TAB>time " prefix is dropped first.
// Bounded: the first 20 names, 300 characters each (owner, 2026-12-10).
export const MAX_FAILED_TESTS = 20;
export function failedTestsIn(log) {
  const lines = String(log ?? '').split('\n').map(l => l.replace(/^[^\t\n]*\t[^\t\n]*\t/, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '').replace(/\x1b\[[0-9;]*m/g, '').trimEnd());
  const file = /((?:[\w.@-]+\/)*[\w.@-]+\.(?:test|spec)\.[cm]?[jt]sx?)/;
  const out = [];
  lines.forEach((l, i) => {
    const t = l.trim();
    let name = /^✖\s+(.+?)(?:\s+\([\d.]+m?s\))?$/.exec(t)?.[1] ?? /^not ok \d+ - (.+?)(?:\s+#.*)?$/.exec(t)?.[1];
    let at = null;
    const fail = /^(?:FAIL|✕)\s+(\S+)/.exec(t);
    if (fail && !name) { name = fail[1]; at = file.exec(fail[1])?.[1] ?? null; }
    if (!name || /^failing tests:?$/i.test(name) || /^\d+\s+(?:tests?\s+)?failed/i.test(name) || /^\d+\s+problems?\b/i.test(name)) return; // a linter's "✖ 1 problem (1 error, 0 warnings)" summary is no test
    at ??= file.exec(name)?.[1] ?? lines.slice(i + 1, i + 8).map(x => /\btest at (\S+?)(?::\d+)*$/.exec(x.trim())?.[1] ?? null).find(Boolean)?.replace(/^file:\/\/.*?\/(?=tests?\/)/, '') ?? null;
    out.push({ name: name.slice(0, 300), file: at });
  });
  return dedupeTests(out);
}
// The tail of a failed-jobs log, per job: the host's "job<TAB>step<TAB>time " prefix, colours and group marks dropped, each
// job's last lines under its own name, the whole bounded to the last MAX_LOG characters, so the failing line stays in.
export const LOG_LINES = 40, MAX_LOG = 6000, CAUSE_LINES = 8;
const CAUSE_LINE = /(?:^\s*(?:FAIL\b|[✖✕×])|^not ok \d+|\b(?:assist|lint|format)\/[\w/]+|━━|AssertionError|\berror TS\d+|^Error:|##\[error\])/;
const PLAIN_EXIT = /Process completed with exit code/;
// The pack check names the kind it refused and a count, never a line ("refused: hostname x10"): the round is told where to look.
const PACK_REFUSAL = /refused: ([a-z][\w -]*?) x\d+/i;
const packHint = kind => `The pack check refused "${kind}" and names no line. Read the lines your branch adds (git diff origin/main...HEAD) for that kind: a "hostname" is a word, a dot and a word in code, a comment or a test (a property read, or a file name), so write the dot escaped or rename it. Then run PR_BODY="..." npm run prepush.`;
export function failedLogTail(log) {
  const jobs = new Map();
  for (const raw of String(log ?? '').split('\n')) {
    const job = /^([^\t\n]*)\t[^\t\n]*\t/.exec(raw)?.[1] ?? '';
    const l = raw.replace(/^[^\t\n]*\t[^\t\n]*\t/, '').replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '').replace(/(?:\x1b|\^\[)\[[0-9;]*m/g, '').trimEnd();
    if (!l.trim() || /^##\[(?:end)?group\]/.test(l)) continue;
    if (!jobs.has(job)) jobs.set(job, []);
    jobs.get(job).push(l);
  }
  // Each job keeps its own last lines within an equal share of the bound, so a long job never crowds the others out: a `gate` that
  // failed for a short job (kind, note, pack) is sent with that job's line, not only the tail of the longest log.
  const share = Math.floor(MAX_LOG / Math.max(jobs.size, 1));
  const text = [...jobs].map(([job, lines]) => {
    const head = job ? `== ${job}\n` : '';
    // A long job's cause often sits above its last lines (a linter's rule and file, a test's name, with only a summary after
    // them): the first error lines that the tail leaves out go first, so a fix round reads the cause and not only the summary.
    const cause = lines.slice(0, -LOG_LINES).filter(l => CAUSE_LINE.test(l) && !PLAIN_EXIT.test(l)).slice(0, CAUSE_LINES).map(l => l.slice(0, 200));
    const lead = cause.length ? `${cause.join('\n')}\n...\n` : '';
    let body = lines.slice(-LOG_LINES).join('\n');
    if (head.length + lead.length + body.length > share) body = body.slice(-Math.max(share - head.length - lead.length, 0));
    return head + lead + body;
  }).join('\n');
  const kind = PACK_REFUSAL.exec(text)?.[1];
  const cut = text.length > MAX_LOG ? text.slice(-MAX_LOG) : text;
  return kind ? `${cut}\n${packHint(kind)}` : cut;
}
function dedupeTests(list) {
  const seen = new Map();
  for (const t of list) { const k = t.name; if (!seen.has(k) || (!seen.get(k).file && t.file)) seen.set(k, t); }
  return [...seen.values()].slice(0, MAX_FAILED_TESTS);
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
// request, a finished check and a published release become events, each with a stable key, so a delivery sent twice adds one event. The ticket
// of a branch: a branch the engine named (<prefix><ticket>) is its ticket; any other branch or a title is read for an id such as ENG-12.
// `known` is the engine's record of its own pull requests (src/pull-record.mjs): asked first, with the repository and number a caller adds as a last object.
export const ticketOf = (prefix = 'of/', known = null) => (branch, ...rest) => {
  const at = rest.at(-1) && typeof rest.at(-1) === 'object' ? rest.pop() : null, texts = rest;
  const recorded = known && at ? known({ ...at, branch }) : null;
  if (recorded) return recorded;
  if (branch?.startsWith(prefix) && /^b-[0-9a-f]{12}$/.test(branch.slice(prefix.length))) return null; // a digest, not a ticket: only the record reads it
  if (branch?.startsWith(prefix) && branch.length > prefix.length) return branch.slice(prefix.length);
  for (const t of [branch, ...texts]) { const m = t?.match(/\b([A-Za-z][A-Za-z0-9]*-\d+)\b/); if (m) return m[1].toUpperCase(); }
  return null;
};

// The stored event of each GitHub object. The webhook door and the poll (src/github-poll.mjs) both build theirs here, so the same
// merge, run or release seen by both is one event.
const stored = (at, more) => ({ ...more, source: 'github', payload: { ...more.payload, ...(at ? { at: Date.parse(at) } : {}) } });
export const prEvent = (repo, p, ticketFor) => stored(p.merged_at, { key: `github:${repo}#${p.number}:merged`, type: 'pr.merged', ticket: ticketFor(p.head?.ref, p.title, { repo, number: p.number }),
  payload: { repo, number: p.number, sha: p.merge_commit_sha, branch: p.head?.ref, url: p.html_url } });
export const runEvent = (repo, r, ticketFor) => stored(r.updated_at, { key: `github:${repo}:run:${r.id}:${r.run_attempt ?? 1}`, type: 'check.finished', ticket: ticketFor(r.head_branch, r.display_title, { repo, numbers: (r.pull_requests ?? []).map(p => p.number) }),
  payload: { repo, name: r.name, path: r.path, run: r.id, attempt: r.run_attempt ?? 1, conclusion: r.conclusion, sha: r.head_sha, branch: r.head_branch, prs: (r.pull_requests ?? []).map(p => p.number), url: r.html_url } });
export const releaseEvent = (repo, r) => stored(r.published_at, { key: `github:${repo}:release:${r.id}`, type: 'release.published', ticket: null,
  payload: { repo, tag: r.tag_name, url: r.html_url } });

export function githubHook({ prefix = 'of/', ticketFor = ticketOf(prefix) } = {}) {
  return {
    name: 'github', signature: h => h['x-hub-signature-256'],
    event(body, { headers }) {
      const kind = headers['x-github-event'], repo = body?.repository?.full_name;
      if (kind === 'pull_request' && body.action === 'closed' && body.pull_request?.merged) return prEvent(repo, body.pull_request, ticketFor);
      if (kind === 'workflow_run' && body.action === 'completed') return runEvent(repo, body.workflow_run, ticketFor);
      if (kind === 'release' && body.action === 'published') return releaseEvent(repo, body.release ?? {});
      return null;
    },
  };
}
