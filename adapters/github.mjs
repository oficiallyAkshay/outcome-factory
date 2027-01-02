// The GitHub adapter, through git and the gh CLI. Every gh call goes to the kernel (src/github-kernel.mjs), which picks the
// sign-in, waits on a spent limit and asks a read again only with its ETag.
import { checkRoots, ownRoot } from '../src/roots.mjs';
import { run as outboundRun } from './outbound.mjs';
// The commands of this adapter go through src/outbound.mjs: a refused answer of `gh` or `git` is logged with its target.
const outRun = target => (cmd, args, opts) => outboundRun({ call: cmd === 'git' ? 'git' : 'gh', target }, cmd, args, opts);
import { runsCounter, TOKEN_SECRET } from '../src/clonometer-check.mjs';
import { keptFacts, FACT_DAY } from '../src/kept-facts.mjs';
import { StringDecoder } from 'node:string_decoder';
import { logArgs, diffSplitter } from '../src/screen.mjs';
import { write, refuseSkipped } from '../src/github-write.mjs';
import { classify as classifyError, isRateFault, isServerFault, mainUnread } from '../src/error-kind.mjs';
import { sleep, clock } from '../src/time.mjs';
import { gateOf } from '../src/gate-of.mjs';
import { lastTry, UNSTABLE } from '../src/second-try.mjs';
import { onceALook, keepLook, forgetLook } from '../src/one-look.mjs';

export class RateLimited extends Error {
  constructor(retryAt) {
    super(`GitHub API rate limit low; retry after ${clock(retryAt)}`);
    this.rateLimited = true;
    this.github = true; // the host's limit: it holds the steps that need the host, never a new run (src/controller.mjs)
    this.retryAt = retryAt;
  }
}

// The budget a gh call spends: `gh pr …` and `gh api graphql` are GraphQL; every other call (gh api, run, workflow, release) is REST.
export const budgetOf = a => (a[0] === 'pr' || (a[0] === 'api' && a[1] === 'graphql') ? 'graphql' : 'core');

// The kernel imports this file, and an adapter reaches the engine only through leaves (tests/import-graph.test.mjs), so this file cannot
// import the kernel: whoever loads it gives its maker here. With options.kernel nothing is made.
let makeKernel = null;
export function useKernel(make) { makeKernel = make; }
function newKernel(options) {
  if (!makeKernel) throw Object.assign(new Error('no GitHub kernel: pass options.kernel, or give createKernel (src/github-kernel.mjs) to useKernel (adapters/github.mjs)'), { kind: 'fatal' });
  return makeKernel(options);
}
const SHA = /^[0-9a-f]{40}$/;
// The output of `git diff --name-status -z -M`, as the host's file list names files: { filename, previous_filename? }.
function namedChanges(out) {
  const t = String(out).split('\0'), files = [];
  for (let i = 0; i < t.length - 1;) files.push(/^[RC]/.test(t[i++]) ? { previous_filename: t[i++], filename: t[i++] } : { filename: t[i++] });
  return files;
}
// An open pull request GitHub has not yet said it can merge or not: it works that out after the first read.
const unsettled = p => p?.state === 'open' && !p.merged && (p.mergeable_state === 'unknown' || p.mergeable_state === null);
// A few at a time, the answers in the order of the list.
const fewAtOnce = async (list, work, size = 4) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(...await Promise.all(list.slice(i, i + size).map(work)));
  return out;
};

// How long the head and base of a pull request just read serve the next question of the same look (prView near).
const NEAR_MS = 10_000;

// A read token lent by a pool (config adapters.github.readToken; Pool Shark's `lend` and `report` commands fit). GitHub gives each
// GitHub App installation its own hourly budget, apart from the login's: the engine's REST reads spend that one, and the login's
// budget is left for the writes and for the people and agents who share the login. `lend` is a command that prints one JSON line
// { secret, lease, lease_ends_at }; with no app that has room it prints { reset_at } (or retry_at), the time one has, or fails with
// `until_epoch=<seconds>` on stderr. `report`
// (optional) is a command that takes `<lease> --remaining <n> --reset-at <time>`, so the pool knows the budget and lends the token
// with the most room. Returns lent(): the token in hand ({ token, ends, run, tell(), low(), spent(), dead() }), or null with lent.until
// set while the pool has none with room. A command that failed throws a transient error that names it. Callers that ask at once
// share one command. lent.dead(token) drops a token GitHub refused.
export function lender({ lend, report, run = outRun('lender'), now = Date.now, retryMs = 60_000 } = {}) {
  let held = null, retryAt = 0, broken = null, asking = null;
  // Nothing the command printed goes into the error: it may hold a token.
  const failure = () => Object.assign(new Error(`the GitHub token pool command \`${lend.join(' ')}\` failed (${broken})`), { kind: 'transient', github: true, retryAt });
  const parsed = text => { try { return JSON.parse(text); } catch { return null; } };
  // Pool Shark says "every app is spent until <time> (until_epoch=<seconds>)" on stderr only, with exit 3: no room, not a broken command.
  const spentUntil = text => { const m = /\buntil_epoch=(\d{9,11})\b/.exec(String(text ?? '')); return m ? { reset_at: new Date(Number(m[1]) * 1000).toISOString() } : null; };
  const ask = async () => {
    let j, how = null;
    try { j = parsed(await run(lend[0], lend.slice(1), { timeout: 60_000 })); }
    catch (e) { j = parsed(e?.out) ?? spentUntil(e?.err); how = e?.timedOut ? 'timed out' : typeof e?.code === 'number' ? `exit ${e.code}` : String(e?.code ?? 'it did not run'); }
    const end = Date.parse(j?.lease_ends_at), room = Date.parse(j?.reset_at ?? j?.retry_at);
    broken = null;
    if (!j?.secret && room > now()) { lent.until = retryAt = room; return null; }
    if (!j?.secret && how === 'exit 3') { lent.until = retryAt = now() + retryMs; return null; } // exit 3: no lane has room, a wait like a spent limit
    if (how || !j?.secret || !Number.isFinite(end)) { broken = how ?? 'it lent no token'; retryAt = now() + retryMs; throw failure(); }
    const token = j.secret, lease = j.lease;
    const tell = (remaining, at) => {
      if (!Array.isArray(report) || !report.length || !lease) return;
      return Promise.resolve().then(() => run(report[0], [...report.slice(1), lease, '--remaining', String(Math.max(0, Math.floor(remaining))), '--reset-at', new Date(at).toISOString()], { timeout: 30_000 })).catch(() => {});
    };
    const mine = {
      token, until: end - 5 * 60_000, ends: end, tell,
      run: (cmd, args, opts) => run(cmd, args, { ...opts, env: { ...opts?.env, GH_TOKEN: token } }),
      // Low: the next call asks the pool again after a short pause (it lends the token with the most room). Spent: the pool is told so.
      low() { if (held === mine) { held = null; lent.until = retryAt = now() + retryMs / 2; } },
      spent(at) { const said = tell(0, at > now() ? at : now() + 15 * 60_000); if (held === mine) held = null; return said; }, // resolves once the pool was told
      dead() { lent.dead(token); },
    };
    lent.until = 0;
    return (held = mine);
  };
  const lent = async () => {
    if (!Array.isArray(lend) || !lend.length) return null;
    if (held && now() < held.until) return held;
    held = null;
    if (now() < retryAt) { if (broken) throw failure(); return null; }
    return asking ??= ask().finally(() => { asking = null; });
  };
  lent.until = 0;
  lent.dead = token => { if (held?.token === token) held = null; };
  return lent;
}

// The visibility of many repositories in one GraphQL call (one point of the GraphQL budget, none of the REST one): a Map of
// slug -> 'public' | 'private' | null (GitHub does not know the repository, or will not say). When one repository is not found gh
// exits 1 and still prints the others, so the answer is then read from its output.
export async function visibilities(slugs, { kernel, run = outRun('visibility'), timeout = 120_000 } = {}) {
  const seen = new Map(slugs.map(s => [s, null]));
  const list = [...seen.keys()].filter(s => /^[\w.-]+\/[\w.-]+$/.test(s));
  if (!list.length) return seen;
  const query = `query{${list.map((s, i) => { const [owner, name] = s.split('/'); return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){isPrivate}`; }).join(' ')}}`;
  let text;
  try { text = await (kernel ?? newKernel({ run })).gh(['api', 'graphql', '-f', `query=${query}`], { own: true, timeout }); }
  catch (e) {
    if (e?.rateLimited || isRateFault(e) || !e?.out) throw withKind(e);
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
const GENERIC_NOTE = /^(Process completed with exit code \d+\.?|The operation was canceled\.?)$/i;
const HANG_HINT = 'The job was stopped at its time limit, so it has no log: a test or command in it never ends (an open timer, handle or child process, or a wait on a state that never comes). Find what your change added that can hang, make it end, and run each test file by path.';
// The check run id in a check's link: an Actions job (…/runs/1/job/2) or a check run (…/runs/2).
// The logs of failed jobs, read once: a job that ended never changes its log, and a rerun gives its job a new id. One read of a log
// costs four or more requests, and a pull request with a failed check was read again at every look. Kept in order of last use,
// at most LOGS_KEPT characters in all. A log that is empty or not there is not kept: GitHub may still be saving it.
const LOGS_KEPT = 8_000_000;
const MERGES_MS = 5 * 60_000;
const MERGES_PAGE = 100;
export function logStore(read, max = LOGS_KEPT) {
  const kept = new Map(), asked = new Map();
  let size = 0;
  const drop = key => { size -= kept.get(key).length; kept.delete(key); };
  return async (run, jobs) => {
    const key = jobs.length ? `${run} ${[...jobs].sort().join(' ')}` : null;
    if (key && kept.has(key)) { const text = kept.get(key); kept.delete(key); kept.set(key, text); return text; }
    if (key && asked.has(key)) return asked.get(key);
    const reading = (async () => String((await read(run)) ?? ''))();
    if (!key) return reading;
    asked.set(key, reading);
    try {
      const text = await reading;
      if (text.trim() && text.length <= max) { kept.set(key, text); size += text.length; while (size > max) drop(kept.keys().next().value); }
      return text;
    } finally { asked.delete(key); }
  };
}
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
// The jobs of the newest runs that were cancelled, with the minutes each ran before the cut: the time limit they hit.
const cutOf = rollup => (rollup ?? []).filter(c => c.conclusion === 'CANCELLED' && (c.name ?? c.context)).map(c => {
  const ms = Date.parse(c.completedAt ?? '') - Date.parse(c.startedAt ?? '');
  return { name: c.name ?? c.context, ...(ms > 0 && { minutes: Math.round(ms / 60000) }) };
});
// When every failed check of the newest runs is a cancelled job (or the aggregate of a run that holds one), the time the last cancel ended, in ms; else null.
// Only the summary job of a run (`gate`, or the required check) is excused: it fails because a job it needs was cancelled. A job that
// failed itself is a failure, also when another job of its run was cancelled.
const SUMMARY_JOBS = new Set(['gate']);
const cancelOnlyAt = (rollup, summary = SUMMARY_JOBS) => {
  const runs = new Set(cancelledOf(rollup)), bad = (rollup ?? []).filter(c => classify(c) === 'fail');
  if (!bad.length || !bad.every(c => c.conclusion === 'CANCELLED' || (summary.has(c.name ?? c.context) && c.detailsUrl && runs.has(runUrlOf(c.detailsUrl))))) return null;
  const latest = list => Math.max(...list.map(c => Date.parse(c.completedAt ?? '')).filter(Number.isFinite));
  // An abandoned job (its runner was lost) ends cancelled with no end time: the last end of any job of the runs stands for it, else null.
  const at = latest((rollup ?? []).filter(c => c.conclusion === 'CANCELLED'));
  if (Number.isFinite(at)) return at;
  const any = latest(rollup ?? []);
  return Number.isFinite(any) ? any : null;
};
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

const METHODS = ['squash', 'rebase', 'merge'];

export const NO_CHANGE = 'no-change';

// The host's answer to a rerun of a check run that is still running ("This workflow is already running", "cannot be rerun: it is in progress").
const ALREADY_RUNNING = /already running|cannot be rerun[^\n]*\b(?:in progress|running)\b/i;

export const PASSED = new Set(['success', 'neutral', 'skipped']);
// A commit of main with no result of a check, once it is this old, is not asked for that check again for as long (newestResult).
const NO_RESULT_MS = 60 * 60_000;
// How long the time GitHub made the repository is kept: one replaced under its name is seen within it.
const CREATED_MS = 60 * 60_000;

// GitHub's list price per billable minute of a standard runner, by its OS; config github.minuteCost overrides.
const MINUTE_COST = { UBUNTU: 0.008, WINDOWS: 0.016, MACOS: 0.08 };

// A file lies under a `directPaths` entry when it is that path or below it. One `*` in an entry stands for one whole folder name,
// so `projects/*/inbox` covers the inbox of a project the setting does not list yet.
export function underPath(file, entry) {
  const want = entry.replace(/\/$/, '').split('/'), got = String(file).split('/');
  return got.length >= want.length && want.every((w, i) => w === '*' ? got[i] !== '' : w === got[i]);
}

// A setting that lists the same folder for several projects (`projects/a/inbox`, `projects/b/inbox`) means every project's: a
// project added later has no entry yet, and its timed job's first push stopped builds as stray (live, 2027-01-02). Entries that differ
// only in one folder name, two or more of them, add the entry with a star there.
export function widenPaths(entries) {
  const list = (entries ?? []).map(e => String(e).replace(/\/$/, '')), out = new Set(list);
  const groups = new Map();
  for (const e of list) {
    const seg = e.split('/');
    if (seg.length < 3 || seg.includes('*')) continue;
    for (let i = 1; i < seg.length - 1; i++) {
      const key = `${i}|${seg.map((x, j) => j === i ? '*' : x).join('/')}`;
      (groups.get(key) ?? groups.set(key, new Set()).get(key)).add(seg[i]);
    }
  }
  for (const [key, names] of groups) if (names.size >= 2) out.add(key.slice(key.indexOf('|') + 1));
  return [...out];
}

export function github({ repo, requiredCheck, run: runWith = outRun(repo ?? 'local'), cwd, minuteCost = MINUTE_COST, base: cfgBase, remote: cfgRemote = 'origin', limits = {}, deploy, releaseWorkflow, directPaths, ownRootBranches, settleMs = 5000, readToken, limiter, keepDir, ...more } = {}) {
  directPaths = directPaths?.length ? widenPaths(directPaths) : directPaths;
  // more.kernel: the engine's kernel. None: one is made here from run, the lenders and keepDir (the folder of the kept answers).
  // limiter: { hold, settle } (src/pr-limit.mjs writeLimiter): every write below takes its turn from it through write() (src/github-write.mjs).
  // A write that goes round write() is refused, and its error names the limiter. With no limiter (a tool with no database) a write is marked only.
  const put = (kind, key, fn, o) => write(limiter, kind, `${repo ?? ''}:${key}`, fn, o).finally(() => { near.clear(); forgetLook(); });
  const guarded = refuseSkipped(runWith);
  // readToken: a lender (one for the process, src/engine.mjs) or the config's { lend, report }.
  const lenderOf = token => (typeof token === 'function' ? token : token ? lender({ ...token, run: guarded }) : null);
  const { callMs = 120_000, pushMs = 300_000, grace, unknownMs = 2500 } = limits;
  // The base branch and remote (adapters.agent.base and remote) every push, diff and pull request here uses: the same
  // ones the run's worktree started from. Not set: the remote's default branch, origin.
  const baseName = cfgBase ? String(cfgBase).replace(/^refs\/heads\//, '').replace(new RegExp(`^${cfgRemote}/`), '') : undefined;
  // No call waits the exec default of 30 minutes (reads 2, a push 5); a timeout is a short fault, so the step waits and tries again.
  const run = (cmd, args, opts) => guarded(cmd, args, { timeout: cmd === 'git' && args[0] === 'push' ? pushMs : callMs, ...(grace != null && { grace }), ...opts });
  // A base may come written as the worktree names it (`origin/main`, `refs/heads/main`); the remote knows the bare branch name.
  const bare = (base, remote) => (base === 'HEAD' ? base : String(base).replace(/^refs\/heads\//, '').replace(new RegExp(`^${remote}/`), ''));
  // The head a branch diff reads: the commit given, else the local branch, else the branch as the remote holds it (a run on another
  // machine pushes from there and leaves no local branch). A branch found nowhere is a typed fault, never a bare git error.
  const headOf = async (branch, commit, dir, remote) => {
    if (commit) return commit;
    for (const ref of [`refs/heads/${branch}`, `refs/remotes/${remote}/${branch}`]) {
      try { return String(await run('git', ['rev-parse', '--verify', `${ref}^{commit}`], dir ? { cwd: dir } : undefined)).trim(); } catch (e) { if (e?.code !== 128) throw e; }
    }
    throw Object.assign(new Error(`the branch ${branch} is in neither refs/heads nor refs/remotes/${remote}, so its changes cannot be read`), { kind: 'refused', faultCause: 'branch-unread' });
  };
  const fetchBase = (base, dir, remote) => run('git', ['fetch', '--quiet', remote, `+${base === 'HEAD' ? 'HEAD' : `refs/heads/${base}`}:refs/remotes/${remote}/${base}`], dir ? { cwd: dir } : undefined);
  let own = more.kernel ?? null;
  const kernel = () => own ??= newKernel({ run: runWith, lend: lenderOf(readToken), keepDir, callMs, ...(grace != null && { grace }) });
  // A write that skipped write() is refused here, before the kernel (it may be another process's).
  const send = refuseSkipped((_, args, opts) => kernel().gh(args, opts));
  const call = (args, opts) => send('gh', args, { ...(repo && { repo }), ...(cwd && { cwd }), ...opts });
  // own: the call goes with the login also when a token is lent (its answer depends on who asks).
  const gh = (...a) => call(a), ghOwn = (...a) => call(a, { own: true });
  const json = async (...a) => JSON.parse((await gh(...a)) || 'null');
  // A fact about main that many runs ask at once: the kernel answers it from one call for up to a minute (SHARE_MS). Never a pull
  // request's head or checks.
  const SHARED = { shared: true };
  const sharedJson = async path => JSON.parse((await call(['api', path], SHARED)) || 'null');
  // A REST read by path.
  const get = async (path, opts) => JSON.parse((await call(['api', path], opts)) || 'null');
  // Every page of a list of 100 a page; `key` names the list in the answer. A list too long to read whole is a fault, never cut short.
  const paged = async (path, key, opts) => {
    const out = [];
    for (let page = 1; page <= 30; page++) {
      const got = await get(page > 1 ? `${path}&page=${page}` : path, opts), list = key ? got?.[key] : got;
      if (!Array.isArray(list)) return out;
      out.push(...list);
      if (list.length < 100) return out;
    }
    throw Object.assign(new Error(`more than 3000 entries at ${path}`), { kind: 'refused' });
  };
  // What a look asks about a pull request and its checks is asked once for the whole look (src/one-look.mjs).
  const lookKey = path => `${cwd ?? ''} ${path}`;
  const getOnce = (path, opts) => onceALook(lookKey(path), () => get(path, opts));
  const pagedOnce = (path, key, opts) => onceALook(lookKey(`all ${path}`), () => paged(path, key, opts));
  const checkRunsAt = (ref, query = '', opts) => pagedOnce(`${api}/commits/${ref}/check-runs?${query}per_page=100`, 'check_runs', opts);
  const notesOf = id => onceALook(lookKey(`notes ${id}`), () => json('api', `${api}/check-runs/${id}/annotations`));
  // The names of the workflows of a head: a spent limit gives none, and then every check of the head counts by itself.
  const spentAsNone = async read => { try { return await read(); } catch (e) { if (e?.rateLimited) return null; throw e; } };
  // A pull request in the words of `gh pr view --json`, read over REST only: the pull request, and its check runs, statuses and files
  // only when a wanted field needs them. Only the fields asked for are returned.
  // near: the answer this same object got for the pull request a moment ago will do. One look at a waiting pull request reads it, then asks
  // whether main changed one of its files, which needs only its head and base: that second read counted every time, because GitHub's
  // answer for a pull request changes with each push to its repository. Any write by this object ends what is kept.
  const near = new Map(); // number -> { at, p }
  const prView = async (number, fields, opts) => {
    const { settle, near: reuse, ...how } = opts ?? {}, wanted = fields.split(',');
    const had = reuse && near.get(String(number));
    let p = had && Date.now() - had.at < NEAR_MS ? had.p : await getOnce(`${api}/pulls/${number}`, how);
    // settle: a second and a third look while GitHub has not worked out whether it merges.
    for (let again = 0; settle && again < 2 && unsettled(p); again++) {
      await sleep(unknownMs);
      p = await get(`${api}/pulls/${number}`, how);
    }
    if (!p) return p;
    if (settle) keepLook(lookKey(`${api}/pulls/${number}`), p);
    if (p !== had?.p) { if (near.size > 200) near.clear(); near.set(String(number), { at: Date.now(), p }); }
    opts = how;
    const files = wanted.includes('files') ? (await restFiles(number)).map(path => ({ path })) : undefined;
    const sha = p.head?.sha, checks = wanted.includes('statusCheckRollup') && sha;
    const runs = checks ? await checkRunsAt(sha, '', opts) : [];
    const statuses = checks ? await pagedOnce(`${api}/commits/${sha}/status?per_page=100`, 'statuses', opts) : [];
    const up = x => (x == null ? x : String(x).toUpperCase());
    // newest() groups checks by workflow, and a check run does not name its workflow. With more than one run at the head the list of
    // runs names each; a run it does not name stands alone, so none of its checks is dropped for another run's.
    const runNumber = r => /\/runs\/(\d+)/.exec(r.details_url ?? '')?.[1]; // as newest() reads it
    const ids = new Set(runs.map(runNumber).filter(Boolean));
    let flows = new Map();
    if (ids.size > 1) {
      const list = (await spentAsNone(() => getOnce(`${api}/actions/runs?head_sha=${sha}&per_page=100`, opts)))?.workflow_runs ?? [];
      flows = new Map(list.map(r => [String(r.id), flowOf(r)]));
    }
    const flow = id => (id ? flows.get(id) ?? `run ${id}` : undefined);
    const all = {
      unknown: unsettled(p) || undefined, url: p.html_url, title: p.title, state: p.merged ? 'MERGED' : p.state === 'closed' ? 'CLOSED' : 'OPEN',
      mergeable: p.mergeable === true ? 'MERGEABLE' : p.mergeable === false ? 'CONFLICTING' : 'UNKNOWN', mergeStateStatus: up(p.mergeable_state) ?? 'UNKNOWN',
      files, headRefName: p.head?.ref, headRefOid: sha, baseRefName: p.base?.ref, changedFiles: p.changed_files, autoMergeRequest: p.auto_merge,
      isCrossRepository: !p.head?.repo || p.head.repo.full_name !== p.base?.repo?.full_name,
      mergeCommit: p.merged && p.merge_commit_sha ? { oid: p.merge_commit_sha } : null,
      statusCheckRollup: [
        ...runs.map(r => ({ __typename: 'CheckRun', name: r.name, status: up(r.status), conclusion: up(r.conclusion), detailsUrl: r.details_url, startedAt: r.started_at, completedAt: r.completed_at, workflowName: flow(runNumber(r)) })),
        ...statuses.map(x => ({ __typename: 'StatusContext', context: x.context, state: up(x.state), ...(x.target_url && { targetUrl: x.target_url }) })),
      ],
    };
    return Object.fromEntries(wanted.filter(f => all[f] !== undefined).map(f => [f, all[f]]));
  };
  const flowOf = r => String(r.path ?? r.name).replace(/@.*$/, '');
  // A commit's file names and message never change: kept by repository and sha (more.commits, the engine's database: src/db.mjs),
  // so GitHub is asked once for all the pull requests and processes that look at it. Null when the answer lists no files.
  const commitOf = async sha => {
    const keep = repo && SHA.test(sha) ? more.commits : null;
    try { const had = keep?.commitFiles(repo, sha); if (had) return had; } catch { /* asked */ }
    const got = await sharedJson(`${api}/commits/${sha}`);
    if (!Array.isArray(got?.files)) return null;
    const c = { files: got.files.map(f => ({ filename: f.filename, ...(f.previous_filename && { previous_filename: f.previous_filename }) })), message: String(got.commit?.message ?? '') };
    try { keep?.keepCommitFiles(repo, sha, c); } catch { /* not kept: it is asked again */ }
    return c;
  };
  const restFiles = async number => (await paged(`${api}/pulls/${number}/files?per_page=100`)).map(f => f.filename);

  // ----- local git: what a checkout of this repository answers with no call. Each fault gives the read to REST. -----
  const git = (...a) => run('git', a, cwd ? { cwd } : undefined);
  const checkout = async () => {
    if (!cwd) return false;
    try {
      if (String(await git('rev-parse', '--is-shallow-repository')).trim() !== 'false') return false;
      if (!repo) return true;
      // A checkout of another repository (one moved since the pull request, src/engine.mjs pullHome) holds other pull requests.
      const url = String(await git('remote', 'get-url', cfgRemote)).trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
      return [`/${repo}`, `:${repo}`].some(end => url.endsWith(end.toLowerCase()));
    } catch { return false; }
  };
  const isAncestor = (a, b) => git('merge-base', '--is-ancestor', a, b).then(() => true, e => { if (e?.code === 1) return false; throw e; });
  const fetchPull = (number, base) => git('fetch', '--quiet', cfgRemote, `+refs/heads/${base}:refs/remotes/${cfgRemote}/${base}`, `+refs/pull/${number}/head:refs/remotes/${cfgRemote}/pull/${number}`);
  const changes = async (...range) => namedChanges(await run('git', ['diff', '--name-status', '-z', '-M', '--ignore-submodules=none', ...range], { ...(cwd && { cwd }), whole: true }));
  // An open pull request's head and base here, fetched once: { head, base }, or null. A merged one's base already holds it, so the
  // host is asked.
  const pullHere = async (number, p) => {
    if (p?.state !== 'OPEN' || !p.headRefOid || !p.baseRefName || !await checkout()) return null;
    try {
      await fetchPull(number, p.baseRefName);
      await git('cat-file', '-e', `${p.headRefOid}^{commit}`);
      return { head: p.headRefOid, base: `refs/remotes/${cfgRemote}/${p.baseRefName}` };
    } catch { return null; }
  };
  const filesOf = async (number, p) => {
    const here = await pullHere(number, p);
    if (here) try { return (await changes(`${here.base}...${here.head}`)).map(f => f.filename); } catch { /* the host is asked */ }
    return restFiles(number);
  };
  // The host's compare of two commits, { status, commits: [{ sha, commit: { message } }] }.
  const compare = async (from, to) => {
    if (SHA.test(from) && SHA.test(to) && await checkout()) {
      try {
        await git('fetch', '--quiet', cfgRemote, from, to);
        const status = from === to ? 'identical' : await isAncestor(from, to) ? 'ahead' : await isAncestor(to, from) ? 'behind' : 'diverged';
        const commits = String(await run('git', ['log', '-z', '--reverse', '--topo-order', '--format=%H%n%B', `${from}..${to}`], { cwd, whole: true }))
          .split('\0').filter(Boolean).map(c => ({ sha: c.slice(0, c.indexOf('\n')), commit: { message: c.slice(c.indexOf('\n') + 1) } }));
        return { status, commits };
      } catch { /* the host is asked */ }
    }
    return get(`${api}/compare/${from}...${to}`);
  };
  // A rerun the host refuses because the run is already running is a rerun that worked: the checks are running again.
  const rerunRun = async id => {
    try { await put('run.rerun', `rerun:${id}`, () => gh('run', 'rerun', id, '--failed')); }
    catch (e) { if (!ALREADY_RUNNING.test(String(e?.message ?? e))) throw e; }
  };
  const api = `repos/${repo ?? '{owner}/{repo}'}`;
  // What rarely changes is kept with its age (src/kept-facts.mjs): in the engine's database, else for the life of this adapter.
  const facts = repo && more.facts ? more.facts : keptFacts();
  // The repository's own facts, kept a day: { default_branch, private, fork, archived }.
  const readInfo = async () => {
    const r = await sharedJson(api);
    return r?.default_branch ? facts.set(repo, 'info', { default_branch: r.default_branch, private: r.private === true, fork: r.fork === true, archived: r.archived === true }) : r;
  };
  const mainName = async () => baseName ?? (facts.get(repo, 'info', FACT_DAY)?.value ?? await readInfo())?.default_branch;
  // The required checks of the base branch: the setting wins; with none, GitHub's rules of the branch name them (classic branch
  // protection when the rules name none), and the answer is kept for a day. A read
  // that fails gives the last answer, or none, and is not kept. `requiredRead` throws on a fault; `requiredChecks` never does.
  const lastRules = branch => facts.get(repo, `rules:${branch ?? baseName ?? facts.get(repo, 'info')?.value.default_branch}`)?.value ?? [];
  const requiredRead = async onBranch => (requiredCheck ? [requiredCheck] : rulesRead(onBranch));
  const rulesRead = async onBranch => {
    const branch = onBranch ?? await mainName();
    if (!branch) return [];
    const had = facts.get(repo, `rules:${branch}`, FACT_DAY);
    if (had) return had.value;
    const names = new Set();
    for (const r of [(await get(`${api}/rules/branches/${encodeURIComponent(branch)}`)) ?? []].flat())
      if (r?.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks ?? []) if (c?.context) names.add(c.context);
    if (!names.size) {
      try {
        const p = await get(`${api}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`);
        for (const c of [...(p?.contexts ?? []), ...(p?.checks ?? []).map(x => x?.context)]) if (c) names.add(c);
      } catch (e) { if (!/HTTP 404|not protected|not enabled/i.test(String(e?.message ?? e))) throw e; }
    }
    return facts.set(repo, `rules:${branch}`, [...names]);
  };
  const requiredChecks = async branch => { try { return await requiredRead(branch); } catch { return lastRules(branch); } };
  // The checks that hold a pull request: the setting's and every one GitHub requires. The setting alone answers for main, where a check
  // that runs only on pull requests never reports; on a pull request such a check still blocks the merge, so its failure must be seen.
  const pullChecks = async branch => { try { return [...new Set([...(requiredCheck ? [requiredCheck] : []), ...await rulesRead(branch)])]; } catch { return requiredCheck ? [requiredCheck] : lastRules(branch); } };
  // Whether the base branch takes changes only through a pull request, from everybody: an active `pull_request` rule that nobody bypasses.
  // The branch's rules do not name who bypasses them; the ruleset does, and only to a sign-in that may change it, so it is read with the
  // login. False whenever that cannot be confirmed. Kept a day; a read that fails, or gives no answer, is not kept.
  const pullRequestsOnly = async () => {
    try {
      const branch = baseName && baseName !== 'HEAD' ? baseName : await mainName();
      if (!branch) return false;
      const had = facts.get(repo, `pronly:${branch}`, FACT_DAY);
      if (had) return had.value;
      const rules = await get(`${api}/rules/branches/${encodeURIComponent(branch)}?per_page=100`);
      if (!Array.isArray(rules)) return false;
      let only = false;
      for (const r of rules.filter(r => r?.type === 'pull_request' && r.ruleset_id)) {
        const bypass = JSON.parse((await call(['api', `${api}/rulesets/${r.ruleset_id}`], { own: true })) || 'null')?.bypass_actors;
        if (only = Array.isArray(bypass) && !bypass.length) break;
      }
      return facts.set(repo, `pronly:${branch}`, only);
    } catch { return false; }
  };
  const finishedOf = runs => runs.filter(r => String(r.status).toLowerCase() === 'completed' && String(r.conclusion).toLowerCase() !== 'cancelled').sort((a, b) => b.id - a.id)[0] ?? null;
  // The runs of one named check at a commit, for a caller that asks for each of `names` in turn: with more than one name the commit's
  // whole list is read, once, not one read for each name.
  const runsByName = (sha, names, opts) => {
    let whole;
    return async name => (names.length > 1 ? (await (whole ??= checkRunsAt(sha, '', opts))).filter(r => r.name === name) : checkRunsAt(sha, `check_name=${encodeURIComponent(name)}&`, opts));
  };
  // Whether the workflow run a check run belongs to ended cancelled. A read that fails says no: the check then counts as it reported.
  const runCancelled = async r => {
    const id = runIdOf(r.details_url);
    if (!id) return false;
    try { return String((await json('api', `${api}/actions/runs/${id}`))?.conclusion).toLowerCase() === 'cancelled'; } catch { return false; }
  };
  // The newest finished run of each named check at a commit (a cancelled run is no result): { name, run } for each, run null when none.
  // kept: what was kept of the commit, by check name; keep(name, what): told each answer that may be kept.
  const finishedAt = async (sha, names, { kept, keep, old }) => {
    const out = [], read = runsByName(sha, names);
    for (const name of names) {
      const k = kept?.[name];
      if (k?.run || k?.none > Date.now()) { out.push({ name, run: k.run ?? null, empty: !!k.empty }); keep(name, k); continue; }
      const runs = await read(name);
      // A red check of a workflow run that was cancelled as a whole (its jobs never got a runner, then the gate step ran and failed on
      // the cancelled needs) is no result: the run is passed over like a cancelled one, and the next finished run decides.
      let run = null;
      for (let rest = runs; (run = finishedOf(rest)) && !PASSED.has(String(run.conclusion).toLowerCase()) && await runCancelled(run); rest = rest.filter(r => r !== run));
      out.push({ name, run, empty: !runs.length });
      if (run && PASSED.has(String(run.conclusion).toLowerCase())) { if (runs.every(r => String(r.status).toLowerCase() === 'completed')) keep(name, { run: { id: run.id, status: run.status, conclusion: run.conclusion, details_url: run.details_url, html_url: run.html_url } }); }
      else if (!run && old && runs.every(r => String(r.status).toLowerCase() === 'completed')) keep(name, { none: Date.now() + NO_RESULT_MS, ...(!runs.length && { empty: true }) });
    }
    return out;
  };
  // See mainRun: the one read of the newest finished result, which the repair of a red main reads.
  // A failed commit the culprit answer called "did not repeat" is cleared ({ sha, id }: the newest failed run the engine had seen): its
  // failed runs up to that id count as passed. A later failed run of it has a higher id and counts again (src/main-red.mjs).
  let clearedMain = null;
  // A passed result of a commit that is no longer the newest is kept in the database, and so is, for an hour, that an older commit has none
  // (the commits under the last one of a push). Always read: the newest commit, a commit whose check failed or still runs (a rerun ends it),
  // the commit an event names (live).
  const newestResult = async (branch, names, { live } = {}) => {
    const was = facts.get(repo, `results:${branch}`)?.value ?? {}, now = {};
    const got20 = await get(`${api}/commits?sha=${encodeURIComponent(branch)}&per_page=20`), list = Array.isArray(got20) ? got20 : [];
    const tip = list[0]?.sha;
    // A page with no run of the check at all (the repository does not run it there) is kept for its newest commit: nothing is asked
    // again until main moves. An event that names a commit reads all the same.
    const bare20 = `norun:${branch}`, asks = JSON.stringify(names);
    if (!live && tip) { const had = facts.get(repo, bare20)?.value; if (had?.tip === tip && had.names === asks) return null; }
    let empty = true;
    // Only the commits of this list stay kept, in its order, so a look that learned nothing writes nothing.
    const keepAll = () => {
      const next = Object.fromEntries(list.filter(c => now[c.sha]).map(c => [c.sha, now[c.sha]]));
      if (JSON.stringify(was) !== JSON.stringify(next)) facts.set(repo, `results:${branch}`, next);
    };
    for (const c of list) if (was[c.sha]) now[c.sha] = was[c.sha];
    for (const c of list.slice(0, 20)) {
      const made = Date.parse(c.commit?.committer?.date ?? ''), old = c.sha !== tip && Date.now() - made > NO_RESULT_MS;
      if (c.sha === tip || c.sha === live) delete now[c.sha]; // read again: what was kept of it no longer stands
      const got = await finishedAt(c.sha, names, { kept: now[c.sha], keep: (name, what) => { now[c.sha] = { ...now[c.sha], [name]: what }; }, old });
      empty &&= got.every(g => g.empty);
      const cleared = g => clearedMain?.sha === c.sha && (clearedMain.id == null || Number(g.run.id) <= Number(clearedMain.id));
      const bad = got.find(g => g.run && !PASSED.has(String(g.run.conclusion).toLowerCase()) && !cleared(g));
      const done = bad ? bad.run : got.every(g => g.run) ? got[0].run : null;
      const passedByClear = !bad && done && !PASSED.has(String(done.conclusion).toLowerCase());
      if (done) keepAll();
      // A gate that passed with its tests skipped (a commit that is not the newest) is no pass and no fail: the commit is passed over, as a cancelled one is.
      if (done && !bad && names.includes('gate') && PASSED.has(String(done.conclusion).toLowerCase()) && gateOf(await checkRunsAt(c.sha)) === 'skipped') continue;
      if (done) return { sha: c.sha, base: branch, tip, conclusion: passedByClear ? 'success' : String(done.conclusion).toLowerCase(), name: bad?.name ?? null, run: runIdOf(done.details_url) ?? null, id: done.id ?? null, url: done.html_url ?? done.details_url };
    }
    keepAll();
    if (tip) { if (empty) facts.set(repo, bare20, { tip, names: asks }); else facts.drop(repo, bare20); }
    return null;
  };
  // The checks that count for a pull request: the required ones, less each failing check whose newest run on the base branch's
  // head failed too (a cancelled run is no failure: the next push to main cancels it). A check red on main is not the branch's fault: it never sends the build to a fix round, which cannot make it
  // green. The base is read only when a check fails.
  const gated = async (rollup, base) => {
    const names = await pullChecks(base);
    const live = newest(rollup ?? []), checks = names.length ? live.filter(c => names.includes(c.name ?? c.context)) : live, { failing } = summarizeChecks(checks);
    if (!failing.length || !base) return checks;
    const last = new Map();
    for (const r of await checkRunsAt(base, '', SHARED)) if (r?.name && !(last.get(r.name)?.id > r.id)) last.set(r.name, r);
    const red = new Set(failing.filter(n => { const r = last.get(n); return r && String(r.status).toLowerCase() === 'completed' && !PASSED.has(String(r.conclusion).toLowerCase()) && String(r.conclusion).toLowerCase() !== 'cancelled'; }));
    return red.size ? Object.assign(checks.filter(c => !red.has(c.name ?? c.context)), { onMain: [...red] }) : checks;
  };
  let merges = null; // the last list of merged pull requests: { since, at, list }
  const failedLogOf = logStore(run => gh('run', 'view', run, '--log-failed'));
  // The runs of the failed checks with their failed jobs, as [[run id, [job id]]]: at most 3 runs.
  const failedRuns = (rollup, failing) => {
    const runs = new Map();
    for (const c of rollup ?? []) {
      const id = failing.includes(c.name ?? c.context) && runIdOf(c.detailsUrl);
      if (!id) continue;
      const job = checkRunId(c.detailsUrl);
      runs.set(id, [...(runs.get(id) ?? []), ...(job && job !== id ? [job] : [])]);
    }
    return [...runs].slice(0, 3);
  };
  const rollupOf = async number => { const p = await prView(number, 'statusCheckRollup,baseRefName'); return gated(p?.statusCheckRollup, p?.baseRefName); };
  const num = t => t.replace(/^v/, '').split('.').map(Number);
  const newer = (a, b) => { const x = num(a), y = num(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0); return 0; };
  const holds = async (sha, ref) => ['ahead', 'identical'].includes((await compare(sha, ref))?.status);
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
    const runs = (await sharedJson(`${api}/actions/workflows/${releaseWorkflow}/runs?status=success&per_page=30${baseName ? `&branch=${baseName}` : ''}`))?.workflow_runs ?? [];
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
    const tags = ((await sharedJson(`${api}/tags?per_page=50`)) ?? []).map(t => t.name).filter(n => /^v?\d+(\.\d+)+$/.test(n)).sort(newer);
    let found = null;
    for (const tag of tags) {
      if (!(await holds(sha, tag))) break;
      found = tag;
    }
    return found && found.replace(/^v/, '');
  };
  const openPulls = () => paged(`${api}/pulls?state=open&per_page=100`);
  // The merge methods GitHub takes: the repository's flags, less what a ruleset of the base branch leaves out (a ruleset can
  // allow rebase only while the flags still say squash). The flags are read with the login: GitHub shows them only to a token that
  // may push. Kept a day; an answer that could not be read whole stays with this adapter only.
  let methods;
  const flagOf = m => (m === 'merge' ? 'allow_merge_commit' : `allow_${m}_merge`);
  const readMethods = async () => {
    let whole = true;
    const fault = e => { if (isRateFault(e) || e.rateLimited) throw e; whole = false; return null; };
    const r = await call(['api', api], { own: true, ...SHARED }).then(t => JSON.parse(t || 'null')).catch(fault);
    let ok = METHODS.filter(m => r?.[flagOf(m)] !== false);
    // Flags the answer does not show are no answer: nothing more is read and nothing kept.
    const shown = METHODS.some(m => typeof r?.[flagOf(m)] === 'boolean');
    const branch = shown && (baseName ?? r.default_branch);
    const rules = branch ? [(await get(`${api}/rules/branches/${encodeURIComponent(branch)}`).catch(fault)) ?? []].flat() : [];
    for (const rule of rules) {
      const only = rule?.type === 'pull_request' && rule.parameters?.allowed_merge_methods;
      if (only) ok = ok.filter(m => only.includes(m));
      if (rule?.type === 'required_linear_history') ok = ok.filter(m => m !== 'merge');
    }
    if (!ok.length) return METHODS;
    return whole && shown ? facts.set(repo, 'methods', ok) : ok;
  };
  const allowed = async () => {
    return facts.get(repo, 'methods', FACT_DAY)?.value ?? await (methods ??= readMethods().catch(e => { methods = undefined; throw e; }));
  };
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
      const had = facts.get(repo, 'created', CREATED_MS); // every job start asks it
      if (had) return had.value;
      try { const t = Date.parse((await sharedJson(api)).created_at); return Number.isFinite(t) ? facts.set(repo, 'created', t) : null; } catch (e) { if (isRateFault(e) || e.rateLimited) throw e; return null; }
    },
    // Whether GitHub keeps the repository archived (read only): true or false; a failed read throws (src/archived-wait.mjs).
    async archived() {
      if (!repo) return false;
      return (await sharedJson(api))?.archived === true;
    },
    // What src/clonometer-check.mjs judges: the repository's visibility, fork and archive state, the workflows of the default branch
    // that run the counter action with the result of the last finished run of each, and the README text. Only a public repository
    // that is not a fork and not archived is read further.
    async counterFacts() {
      if (!repo) return null;
      // A kept answer counts only while it says a public repository that is no fork and not archived; any other is read again.
      const had = facts.get(repo, 'info', FACT_DAY)?.value, info = had && !had.private && !had.fork && !had.archived ? had : await readInfo();
      const seen = { visibility: info?.private === true ? 'private' : 'public', fork: info?.fork === true, archived: info?.archived === true, workflows: [], readme: '' };
      if (seen.visibility !== 'public' || seen.fork || seen.archived) return seen;
      const ref = `ref=${encodeURIComponent(info.default_branch ?? 'main')}`, text = f => Buffer.from(f?.content ?? '', 'base64').toString('utf8');
      const missing = e => { if (/\b404\b|not found/i.test(String(e?.message ?? e))) return null; throw e; };
      const files = (await json('api', `${api}/contents/.github/workflows?${ref}`).catch(missing)) ?? [];
      for (const f of files.filter(x => /\.ya?ml$/i.test(x.name))) {
        if (!runsCounter(text(await json('api', `${api}/contents/${f.path}?${ref}`)))) continue;
        const run = (await json('api', `${api}/actions/workflows/${encodeURIComponent(f.name)}/runs?status=completed&per_page=2`))?.workflow_runs ?? [];
        // A workflow that runs the counter beside other jobs fails as a whole when another job fails: the counter's own job decides.
        const verdict = async r => {
          if (r?.conclusion !== 'failure' || r.id == null) return r?.conclusion ?? null;
          const jobs = (await json('api', `${api}/actions/runs/${r.id}/jobs?per_page=100`).catch(() => null))?.jobs;
          const own = Array.isArray(jobs) ? jobs.filter(j => (j.steps ?? []).some(st => /clonometer/i.test(String(st?.name ?? '')))) : [];
          return own.length && own.every(j => j.conclusion === 'success') ? 'success' : 'failure';
        };
        const row = { path: f.path, conclusion: await verdict(run[0]), before: await verdict(run[1]) };
        // No run yet: when the workflow file was added decides whether the counter has had its first turn (src/clonometer-check.mjs).
        if (!row.conclusion) row.since = (await json('api', `${api}/commits?path=${encodeURIComponent(f.path)}&${ref.replace('ref=', 'sha=')}&per_page=1`).catch(() => null))?.[0]?.commit?.committer?.date ?? null;
        seen.workflows.push(row);
      }
      // The secret names the counter needs (a name list needs no secret value). A failed counter with no such secret is the owner's to fix; an unreadable list leaves it unknown.
      if (seen.workflows.some(w => w.conclusion === 'failure')) {
        const names = (await json('api', `${api}/actions/secrets?per_page=100`).catch(() => null))?.secrets;
        if (Array.isArray(names) && !names.some(x => x?.name === TOKEN_SECRET)) seen.tokenMissing = true;
      }
      seen.readme = text(await json('api', `${api}/readme?${ref}`).catch(missing));
      return seen;
    },
    // The text of a file on the default branch; null when the file is not there. Any other fault throws, so a read that failed is never "absent".
    async fileText(path) {
      if (!repo) return null;
      const ref = `ref=${encodeURIComponent((await mainName()) ?? 'main')}`;
      try {
        const f = await json('api', `${api}/contents/${path}?${ref}`);
        return typeof f?.content === 'string' ? Buffer.from(f.content, 'base64').toString('utf8') : null;
      } catch (e) { if (/\b404\b|not found/i.test(String(e?.message ?? e))) return null; throw e; }
    },
    // Start a run of a workflow file on the default branch (the npm setup starts the release this way), and read the runs it has made
    // since a time (ms): [{ url, status, conclusion }], newest first. A fault throws.
    async runWorkflow(file) {
      if (!repo) throw new Error('no repository');
      await put('api.post', `dispatch:${file}:${Date.now()}`, async () => gh('api', '-X', 'POST', `${api}/actions/workflows/${file}/dispatches`, '-f', `ref=${(await mainName()) ?? 'main'}`));
    },
    async workflowRuns(file, since) {
      const rows = (await json('api', `${api}/actions/workflows/${file}/runs?event=workflow_dispatch&per_page=20`))?.workflow_runs ?? [];
      return rows.filter(r => Date.parse(r.created_at) >= since).map(r => ({ url: r.html_url, status: r.status, conclusion: r.conclusion }));
    },
    // Idempotent: read the remote branch, then push with that value as the lease, so a branch that moved since the read
    // is refused; a branch that is not there yet must still not be. Same tip: nothing to push.
    // Pushes the screened commit to the named branch, never HEAD or what the branch name points at now.
    // lease: the remote head the caller read before it rewrote the branch (a rebase); the push is refused when the branch moved since.
    async push({ branch, commit, cwd: dir = cwd, remote = cfgRemote, lease, to = branch }) {
      const git = (...a) => run('git', a, dir ? { cwd: dir } : undefined);
      const ours = commit ?? String(await git('rev-parse', '--verify', `refs/heads/${branch}`)).trim();
      // `to`: another branch of the remote (an open pull request the run continues). It only moves forward: never a force over its own commits.
      const ref = `refs/heads/${to}`;
      let theirs = lease;
      if (theirs === undefined) {
        try { theirs = String(await git('ls-remote', remote, ref)).trim().split(/\s+/)[0] || null; }
        catch (e) { throw pushError(e, branch); }
      }
      if (theirs === ours) return to;
      if (to !== branch && theirs) {
        try { await git('fetch', '--quiet', remote, ref); await git('merge-base', '--is-ancestor', theirs, ours); }
        catch (e) { throw Object.assign(new Error(`push to ${to} refused: the run's commits do not build on that branch, so nothing was pushed`), { kind: 'refused', cause: e }); }
      }
      // A branch that does not build on the remote's default branch (cut from a clone with other history) is never pushed.
      const b = bare(baseName ?? 'HEAD', remote);
      try { await fetchBase(b, dir, remote); } catch (e) { throw pushError(e, branch); }
      // Its root commits are read against the remote main's, fresh: a branch of old history is never pushed (src/roots.mjs).
      await checkRoots(git, { branch, commit: ours, main: `refs/remotes/${remote}/${b}`, own: ownRootBranches }).catch(e => { throw e?.faultCause === 'remote-main-unread' ? mainUnread(branch, e.cause) : e; });
      if (!ownRoot(branch, ownRootBranches)) {
        try { await git('merge-base', '--is-ancestor', `refs/remotes/${remote}/${b}`, ours); }
        catch (e) {
          if (e?.code !== 1) throw pushError(e, branch);
          throw Object.assign(new Error(`push of ${branch} refused: it does not build on ${remote}/${b}, so nothing was pushed; make the branch again from the current ${remote}/${b}`), { kind: 'refused' });
        }
      }
      try { await put('git.push', `push:${branch}:${ours}`, () => git('push', `--force-with-lease=${ref}:${theirs ?? ''}`, remote, `${ours}:${ref}`)); }
      catch (e) { throw e?.retryAt && !e.rateLimited ? e : pushError(e, branch); } // a turn the limiter holds back is no failed push
      return to;
    },
    // The commit the run's branch holds here (null when it has none).
    async localHead({ branch, cwd: dir = cwd }) {
      return String(await run('git', ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], dir ? { cwd: dir } : undefined).catch(() => '')).trim() || null;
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
    // A checkout of a run on another machine can hold the branch only as the remote's copy: that is read when no local branch is there.
    async tip({ branch, cwd: dir = cwd, remote = cfgRemote }) {
      const rev = ref => run('git', ['rev-parse', '--verify', `${ref}^{commit}`], dir ? { cwd: dir } : undefined);
      try { return String(await rev(`refs/heads/${branch}`)).trim(); } catch { /* try the remote copy */ }
      try { return String(await rev(`refs/remotes/${remote}/${branch}`)).trim(); } catch { /* fetch it below */ }
      // A run on another machine pushed the branch there: this checkout may never have fetched it.
      try { await run('git', ['fetch', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], dir ? { cwd: dir } : undefined); } catch { /* named below */ }
      try { return String(await rev(`refs/remotes/${remote}/${branch}`)).trim(); } catch { /* named below */ }
      throw Object.assign(new Error(`the branch ${branch} is in neither refs/heads nor refs/remotes/${remote}, and the remote holds none, so its changes cannot be read`), { kind: 'refused', faultCause: 'branch-unread' });
    },
    // Every commit the branch adds to the base, message and patch, for the outbound screen: a push sends each commit, not
    // only their net change. The base is fetched first, never trusted from a local ref the agent could move; a fetch
    // that fails, or a diff too long to read whole, throws.
    async diff({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      return String(await run('git', [...logArgs(), '--reverse', '-M', `refs/remotes/${remote}/${base}..${await headOf(branch, commit, dir, remote)}`], { ...(dir && { cwd: dir }), whole: true }));
    },
    // The lines of each named file as the base holds them: { path: Set of lines, or null when the base has no such file }. The outbound
    // screen reads it to leave out a protected line the base already holds (a replayed copy of a base commit has another id).
    async baseLines({ paths, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      const out = {};
      for (const p of paths) {
        try { out[p] = new Set(String(await run('git', ['--no-replace-objects', 'show', `refs/remotes/${remote}/${base}:${p}`], { ...(dir && { cwd: dir }), whole: true })).split('\n')); }
        catch { out[p] = null; }
      }
      return out;
    },
    // The same text as diff, in pieces of at most about `limit` characters cut at line boundaries (src/screen.mjs diffSplitter), for a
    // diff too long to read whole: the whole of it is read, never a tail. Each piece reads as a diff of its own.
    async diffChunks({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote, limit = 4 * 2 ** 20 }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      const pieces = [], split = diffSplitter(limit, p => pieces.push(p)), text = new StringDecoder('utf8');
      await run('git', [...logArgs(), '--reverse', '-M', `refs/remotes/${remote}/${base}..${await headOf(branch, commit, dir, remote)}`], { ...(dir && { cwd: dir }), onStdout: d => split.write(text.write(d)) });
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
      const head = await headOf(branch, commit, dir, remote), tip = `refs/remotes/${remote}/${base}`;
      if (!(await files(`${tip}...${head}`)) || !(await files(`${tip}..${head}`))) return false;
      // A commit whose change the base already holds is no change of this branch: a branch cut before the base's history was
      // rewritten carries the old copies of the base's own commits, under other ids. Only a commit with a change of its own counts.
      const own = await run('git', ['cherry', tip, head], dir ? { cwd: dir } : undefined);
      if (!String(own).split('\n').some(l => l.startsWith('+'))) return false;
      // A squash merge puts the branch's commits on the base as one, under no id of theirs, and the base moves on after it. A merge of the
      // branch that gives the base's own files adds nothing. A merge that conflicts, or a git that cannot try one, counts as a change.
      const opt = dir ? { cwd: dir } : undefined, tree = await run('git', ['rev-parse', `${tip}^{tree}`], opt).then(o => String(o).trim(), () => null);
      const merged = tree && await run('git', ['merge-tree', '--write-tree', tip, head], opt).then(o => String(o).split('\n')[0].trim(), () => null);
      return !tree || merged !== tree;
    },
    // The paths the branch changes against the base (the pull request's file list): the build check reads whether one is a screen.
    async changedFiles({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      return String(await run('git', ['diff', '--name-only', `refs/remotes/${remote}/${base}...${await headOf(branch, commit, dir, remote)}`], dir ? { cwd: dir } : undefined)).split('\n').filter(Boolean);
    },
    // The paths the branch adds against the base (no changed or removed file): the build check that keeps review pictures out of the repository.
    async addedFiles({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      return String(await run('git', ['diff', '--name-only', '--diff-filter=A', `refs/remotes/${remote}/${base}...${await headOf(branch, commit, dir, remote)}`], dir ? { cwd: dir } : undefined)).split('\n').filter(Boolean);
    },
    // The new line numbers the branch changes in each Swift file ({ path: [n] }), for the build check that reads whether they are in a view.
    async changedLines({ branch, commit, base = baseName ?? 'HEAD', cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      const out = String(await run('git', ['diff', '-U0', '--no-color', `refs/remotes/${remote}/${base}...${await headOf(branch, commit, dir, remote)}`, '--', '*.swift'], dir ? { cwd: dir } : undefined)), by = {};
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
      const owner = repo ? repo.split('/')[0] : '{owner}';
      const got = await get(`${api}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}&per_page=100`);
      const p = Array.isArray(got) && got.find(x => x.head?.ref === branch);
      return p ? { number: p.number, url: p.html_url, body: p.body ?? '' } : null;
    },
    // What GitHub shows this repository got since a time (ms): new pull requests, issues, comments and releases, by whoever made them.
    // Each is { type, id, at, mark }; mark names what made it when it carries the factory's mark (a pull request on a factory branch,
    // a text with the factory's hidden mark), else '' (a person's write in a browser). Small listings, newest first, cut to `since`
    // here: an address that holds the time is a new one at each read, so GitHub never answers it "not modified".
    async recentWrites(since, { prefix = 'of/' } = {}) {
      const at = x => Date.parse(x), page = p => `${api}/${p}${p.includes('?') ? '&' : '?'}per_page=100`;
      const hidden = t => /<!-- outcome-factory:[^>]*-->/.test(t ?? '');
      const list = async p => (await json('api', page(p))) ?? [];
      const out = [], upd = x => at(x.updated_at ?? x.created_at);
      // A new issue, pull request or comment moves its issue to the top of this one list (GitHub counts a pull request as an issue), so a
      // repository where it shows nothing since then is not asked for the three others. A full page may hide older ones: then all are
      // asked. An empty list may be a repository with its issues turned off: then its pull requests are asked, and the rest when it has any.
      const latest = await list('issues?state=all&sort=updated&direction=desc');
      const some = !latest.length || latest.length >= 100 || latest.some(i => !(upd(i) < since));
      const pulls = some ? await list('pulls?state=all&sort=created&direction=desc') : [], active = some && latest.length + pulls.length > 0;
      for (const p of pulls) {
        if (at(p.created_at) < since) break;
        const head = p.head?.ref ?? '';
        out.push({ type: 'pr', id: p.number, at: at(p.created_at), head, mark: head.startsWith(prefix) || head.startsWith('review/') ? `branch ${head}` : '' });
      }
      for (const i of active ? await list('issues?state=all&sort=created&direction=desc') : []) {
        if (at(i.created_at) < since) break;
        if (!i.pull_request) out.push({ type: 'issue', id: i.number, at: at(i.created_at), mark: hidden(i.body) ? 'a factory-marked issue' : '' });
      }
      for (const c of active ? await list('issues/comments?sort=created&direction=desc') : []) {
        if (at(c.created_at) >= since) out.push({ type: 'comment', id: c.id, at: at(c.created_at), mark: hidden(c.body) ? 'a factory-marked comment' : '' });
      }
      for (const r of await list('releases')) if (at(r.created_at) >= since) out.push({ type: 'release', id: r.id, at: at(r.created_at), mark: '' });
      return out;
    },
    async openPrs(prefix) {
      return (await openPulls()).filter(p => p.head?.ref?.startsWith(prefix)).map(p => ({ number: p.number, head: p.head.ref }));
    },
    // Each open pull request of the engine's branches with its title and body, for src/pull-words.mjs.
    async openPrTexts(prefix) {
      return (await openPulls()).filter(p => p.head?.ref?.startsWith(prefix)).map(p => ({ number: p.number, head: p.head.ref, title: p.title ?? '', body: p.body ?? '' }));
    },
    async editPr(number, { title, body }) { await put('pr.edit', `edit:${number}:${title.length}:${body.length}`, () => gh('pr', 'edit', String(number), '--title', title, '--body', body)); },
    // The same list with the time each pull request was opened (ms), for src/stale-prs.mjs.
    async openPrsAged(prefix) {
      // Only a pull request from this repository's own branch is the engine's: a fork's branch of the same name is an outsider's, never merged here.
      const own = p => !!p.head?.repo?.full_name && p.head.repo.full_name === p.base?.repo?.full_name;
      return (await openPulls()).filter(p => p.head?.ref?.startsWith(prefix) && own(p)).map(p => ({ number: p.number, head: p.head.ref, created: Date.parse(p.created_at) || null }));
    },
    // Merge a green, clean pull request now, only if its head is still `head` (src/stale-prs.mjs).
    // The method is one the repository allows (squash first): a repository that refuses squash merges made every merge here fail.
    async mergePr(number, head) {
      const ok = await allowed().catch(e => { if (isRateFault(e) || e.rateLimited) throw e; return METHODS; });
      const how = METHODS.find(m => ok.includes(m)) ?? 'squash';
      await put('pr.merge', `merge:${number}:${head}`, () => gh('pr', 'merge', String(number), `--${how}`, '--match-head-commit', head));
    },
    // Turn on auto-merge: GitHub merges the pull request once its required checks pass (src/auto-merge.mjs). False where it cannot wait for
    // them: with no required check GitHub merges at once on this call, so it is never made there, and a repository may not allow it (kept a day).
    async armMerge(number, head, base) {
      if (facts.get(repo, 'noautomerge', FACT_DAY)?.value || !(await rulesRead(base)).length) return false;
      const ok = await allowed().catch(e => { if (isRateFault(e) || e.rateLimited) throw e; return METHODS; });
      const how = METHODS.find(m => ok.includes(m)) ?? 'squash';
      try { await put('pr.merge', `arm:${number}:${head}`, () => gh('pr', 'merge', String(number), '--auto', `--${how}`, '--match-head-commit', head)); }
      catch (e) { if (!/auto.?merge is not allowed/i.test(String(e?.message ?? e))) throw e; facts.set(repo, 'noautomerge', true); return false; }
      return true;
    },
    // Turn it off again. A pull request that is merged or closed, or that has none on, needs nothing.
    async disarmMerge(number) {
      const p = await prView(number, 'state,autoMergeRequest');
      if (p?.state === 'OPEN' && p.autoMergeRequest) await put('pr.merge', `disarm:${number}`, () => gh('pr', 'merge', String(number), '--disable-auto'));
    },
    // Every open pull request, whoever pushed it: its head commit and base, and the status contexts its head already carries
    // (the screen's status sweep, src/engine.mjs, screens a head that lacks its context).
    async prHeads() {
      // Only the statuses are read for each head (free while unchanged): the screen posts its context as a status.
      return fewAtOnce(await openPulls(), async p => ({ number: p.number, branch: p.head?.ref, commit: p.head?.sha, base: p.base?.ref, ...(p.title && { title: p.title }),
        contexts: (await paged(`${api}/commits/${p.head?.sha}/status?per_page=100`, 'statuses')).map(c => c.context) }));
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
    async closePr(number, comment) { await put('pr.close', `close:${number}`, () => gh('pr', 'close', String(number), '--comment', comment)); },
    // Only whether a pull request is 'open', 'merged' or 'closed': one read, with no look at its checks or whether it merges.
    async prState(number) { const p = await prView(number, 'state'); return p ? String(p.state).toLowerCase() : null; },
    // The pull request in no host's words, so another host could fit; state is 'open', 'merged' or 'closed'.
    async pr(number) {
      const p = await prView(number, 'state,mergeable,mergeStateStatus,unknown,statusCheckRollup,headRefName,headRefOid,baseRefName,autoMergeRequest', { settle: true });
      if (!p) return p;
      const rollup = await gated(p.statusCheckRollup, p.baseRefName);
      const { failing, pending: required } = summarizeChecks(rollup);
      // `gated` keeps only the required checks, so a queued or running job that no rule requires was in neither list and the pull request read
      // as green while it ran. Every check of the newest runs of the head that has not ended counts as pending.
      const pending = [...new Set([...required, ...summarizeChecks(newest(p.statusCheckRollup ?? [])).pending])];
      // A required check with no entry at the head never started: it is in neither list, so the wait names it here.
      // Only the entries that speak for the head count: an older, cut-off run's entry of the same name is no result at it.
      const seen = new Set((rollup ?? []).map(c => c.name ?? c.context));
      const absent = (await pullChecks(p.baseRefName)).filter(n => !seen.has(n));
      // An aggregate job reports only after the jobs it needs end: while another check of the head still runs, it is waited for, never "never started".
      const others = absent.length ? summarizeChecks(p.statusCheckRollup ?? []).pending : [], running = others.length > 0;
      const missing = running ? [] : absent;
      const summaryJobs = new Set([...SUMMARY_JOBS, ...(requiredCheck ? [requiredCheck] : [])]);
      // unknown: GitHub still had not said whether it merges, so conflicting and behind are no answer yet.
      return { state: String(p.state).toLowerCase(), conflicting: p.mergeable === 'CONFLICTING', behind: p.mergeStateStatus === 'BEHIND', ...(['DRAFT', 'BLOCKED'].includes(p.mergeStateStatus) && { refused: p.mergeStateStatus.toLowerCase() }), ...(p.unknown && { unknown: true }), ...(p.autoMergeRequest && { armed: true }), ...(p.baseRefName && { base: p.baseRefName }),
        checks: { failing, ...(rollup.onMain && { onMain: rollup.onMain }), pending: running ? [...new Set([...pending, ...absent])] : pending, ...(running && { running: others }), ...(missing.length && { missing }), ...(p.statusCheckRollup && !p.statusCheckRollup.length && { none: true }), cancelled: [...new Set(cancelledOf(failing.length ? newest(p.statusCheckRollup) : rollup))], ...(failing.length && failedRuns(rollup, failing).length && { ran: failedRuns(rollup, failing).map(([id]) => id) }), ...(failing.length && cutOf(newest(p.statusCheckRollup)).length && { cut: cutOf(newest(p.statusCheckRollup)) }), ...(failing.length && cancelOnlyAt(newest(p.statusCheckRollup), summaryJobs) && { cancelledAt: cancelOnlyAt(newest(p.statusCheckRollup), summaryJobs) }) }, branch: p.headRefName, head: p.headRefOid };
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
      return filesOf(number, await checkout() ? await prView(number, 'baseRefName,headRefOid,state', { near: true }) : null);
    },
    // The paths that differ between two commits of the repository (a page change made while a pull request lands, src/steps.mjs).
    async changedBetween(from, to) {
      const c = await get(`${api}/compare/${from}...${to}`);
      return (c?.files ?? []).map(f => f.filename).filter(Boolean);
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
    // live: a commit an event told about, which is read whatever was kept of it.
    async mainRun({ live } = {}) {
      const names = await requiredChecks();
      if (!names.length) return null;
      const base = await mainName();
      try { return base ? await newestResult(base, names, { live }) : null; }
      catch (e) { if (/HTTP 404/.test(String(e?.message ?? e))) facts.drop(repo, 'info'); throw e; } // the default branch may have a new name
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
      const jobs = (await json('api', `${api}/actions/runs/${run.id}/jobs?per_page=100&filter=latest`))?.jobs ?? [];
      const job = jobs.find(j => j.name === 'culprit');
      if (!job) return { none: true, url };
      let a = null;
      try { a = JSON.parse(((await json('api', `${api}/check-runs/${job.id}/annotations`)) ?? []).find(n => n.title === 'broken-by')?.message ?? 'null'); } catch { a = null; }
      // The plan decided there is nothing to rerun: again, decide and range are skipped and the culprit job leaves no annotation. That is an answer of its own: none.
      if (!a && ['again', 'decide', 'range'].every(n => jobs.some(j => j.name === n && j.conclusion === 'skipped'))) return { none: true, skipped: true, url };
      if (!a || a.failed !== sha) return null;
      let pr = null;
      if (/^[0-9a-f]{40}$/.test(String(a.culprit))) {
        try { const p = ((await json('api', `${api}/commits/${a.culprit}/pulls`)) ?? [])[0]; if (p) pr = { number: p.number, title: p.title, branch: p.head?.ref ?? null }; } catch { /* the pull request is named by its number only */ }
      }
      return { failed: a.failed, culprit: a.culprit, pull: a.pull ?? pr?.number ?? null, check: a.check ?? '', url, pr };
    },
    // The test files of one commit that failed and then passed on the second try of the same job, from the warnings the test runner leaves on
    // its checks (scripts/test.mjs), as [{ test, url }]. Only a check that has a warning is read.
    async unstableTests(sha) {
      const rows = ((await json('api', `${api}/commits/${sha}/check-runs?per_page=100`))?.check_runs ?? []).filter(r => r.output?.annotations_count > 0);
      const out = new Map();
      for (const r of rows) for (const n of (await notesOf(r.id)) ?? []) if (n.title === UNSTABLE && n.path && !out.has(n.path)) out.set(n.path, { test: n.path, url: r.html_url });
      return [...out.values()];
    },
    // Runs again the failed jobs of one run (the same call a pull request's checks use).
    async rerunMain(run) { await rerunRun(String(run)); },
    // The failing tests and the last lines of the log of one run, as { tests: [name], log }. A log that cannot be read gives less, never a fault.
    // `check`: the id of the failed check, which a rerun changes; with it the log is read once.
    async runFailures(run, check) {
      let text = '';
      try { text = await failedLogOf(String(run), check ? [String(check)] : []); } catch { /* the log is not there */ }
      return { tests: dedupeTests(failedTestsIn(text)).map(t => t.name).filter(Boolean).slice(0, 20), log: failedLogTail(text) };
    },
    // The newest commit before `from` on the base branch whose required check passed (null when none of the last 20 did).
    async lastPassed(from) {
      const names = await requiredChecks();
      if (!names.length) return null;
      const list = (await sharedJson(`${api}/commits?sha=${from}&per_page=20`)) ?? [];
      for (const c of list.slice(1)) {
        let all = true;
        const read = runsByName(c.sha, names, SHARED);
        for (const name of names) {
          const runs = await read(name);
          if (!runs.some(r => String(r.conclusion).toLowerCase() === 'success')) { all = false; break; }
        }
        if (all) return c.sha;
      }
      return null;
    },
    // Each merge after `pass` up to `fail`, as [{ number, title, branch, sha }] (at most 30), found by the pull requests of each commit.
    async mergesSince(pass, fail) {
      const commits = ((await compare(pass, fail))?.commits ?? []).slice(-30);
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
        const notes = id ? await notesOf(id) : [];
        const refusal = (notes ?? []).find(a => BILLING.test(a.message));
        if (refusal) throw Object.assign(new Error(`GitHub refused to run ${c.name}: ${refusal.message}`), { kind: 'billing', budget: true });
      }
      return sum;
    },
    // The failing tests named in the logs of the failed jobs, as [{ name, file }]: at most 3 runs are read, and a read that
    // fails is skipped, so the answer is only ever shorter.
    async failedTests(number) {
      const rollup = await rollupOf(number);
      const { failing } = summarizeChecks(rollup);
      const runs = failedRuns(rollup, failing);
      const found = [];
      for (const [id, jobs] of runs) { try { found.push(...failedTestsIn(await failedLogOf(id, jobs))); } catch { /* the log is not there: the redo goes without names */ } }
      return dedupeTests(found);
    },
    // The last lines of each failed job's log, for the fix round's prompt (OSS-3372): at most 3 runs are read, a read that fails
    // is skipped, so the answer is only ever shorter, and '' when no log can be read.
    async failedLog(number) {
      const rollup = await rollupOf(number);
      const { failing } = summarizeChecks(rollup);
      const runs = failedRuns(rollup, failing);
      const logs = [];
      for (const [id, jobs] of runs) { try { logs.push(await failedLogOf(id, jobs)); } catch { /* the log is not there: the round goes without it */ } }
      let text = failedLogTail(logs.join('\n'));
      // A job the host stopped at its time limit leaves no failed-step log: its annotation is then the only cause, and the round
      // is told that a command hangs, so it hunts the hang and never sends the same branch again.
      if (!logs.some(l => String(l ?? '').trim())) {
        const cut = [];
        for (const c of rollup ?? []) {
          const id = failing.includes(c.name ?? c.context) && checkRunId(c.detailsUrl);
          if (!id) continue;
          try {
            const all = ((await notesOf(id)) ?? []).map(a => String(a?.message ?? '').trim()).filter(Boolean);
            const notes = all.filter(m => TIME_LIMIT.test(m));
            if (notes.length) { cut.push(`== ${c.name ?? c.context}\n${[...new Set(notes)].join('\n').slice(0, 300)}\n${HANG_HINT}`); continue; }
            // A check with no step log (a gate that prints its refusal as an annotation) is still told its own words: the generic exit line says nothing.
            const said = [...new Set(all.filter(m => !GENERIC_NOTE.test(m)))];
            if (said.length) cut.push(`== ${c.name ?? c.context}\n${said.join('\n').slice(0, 1500)}`);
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
    // known: the head the caller just read, so the pull request is not read for it again.
    async ciUsage(number, known) {
      const head = known ?? (await prView(number, 'headRefOid'))?.headRefOid;
      const at = `repos/${repo ?? '{owner}/{repo}'}/actions/runs`;
      const runs = (await getOnce(`${at}?head_sha=${head}&per_page=100`))?.workflow_runs ?? [];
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
    // Whether the repository allows only rebase merges (src/engine.mjs linearFor).
    async rebaseOnly() {
      try { const m = await allowed(); return m.length === 1 && m[0] === 'rebase'; } catch { return false; }
    },
    // A pull request whose branch holds a merge commit, in a repository that takes only rebase merges, GitHub cannot merge: the branch is
    // made one commit, with REST only, so it runs on any machine and needs no checkout: the tree of the head the checks read, the newest
    // main as its only parent, the pull request's title and the author of that head. When main moved, it is merged in first. A branch that
    // moved since the read is never overwritten, and a conflict with main is the build's. Returns { head } (the new head), or false when
    // nothing was to be done or it could not be done.
    // opts.force: the branch holds no merge commit but the engine's screen refused an earlier commit (src/engine.mjs squashRefused): the same
    // commit is made, as the engine's own author and with opts.message. opts.head: the head the screen read; a branch that moved is left alone.
    async oneCommit(number, opts = {}) {
      const m = await allowed();
      if (!(m.length === 1 && m[0] === 'rebase')) return false;
      const p = await get(`${api}/pulls/${number}`);
      if (p?.state !== 'open' || !p.head?.sha || !p.head.ref || !p.base?.ref) return false;
      const branch = p.head.ref, ref = `${api}/git/refs/heads/${branch}`;
      if (opts.head && p.head.sha !== opts.head) return false;
      if (!opts.force && !(await paged(`${api}/pulls/${number}/commits?per_page=100`)).some(c => c.parents?.length > 1)) return false;
      const there = async () => (await get(`${api}/git/ref/heads/${branch}`))?.object?.sha;
      if (await there() !== p.head.sha) return false;
      const main = (await get(`${api}/git/ref/heads/${p.base.ref}`))?.object?.sha;
      if (!main) return false;
      let tip = p.head.sha, tree = (await get(`${api}/git/commits/${tip}`))?.tree?.sha;
      if ((await get(`${api}/compare/${main}...${tip}`))?.behind_by > 0) {
        try { tip = (await put('api.post', `merge:${number}:${tip}`, () => json('api', `${api}/merges`, '-f', `base=${branch}`, '-f', `head=${main}`)))?.sha ?? tip; } catch { return false; }
        tree = (await get(`${api}/git/commits/${tip}`))?.tree?.sha;
      }
      const who = opts.author ?? (await get(`${api}/git/commits/${p.head.sha}`))?.author ?? {};
      const made = await put('api.post', `one:${number}:${tip}`, () => json('api', `${api}/git/commits`, '-f', `message=${opts.message ?? p.title}`, '-f', `tree=${tree}`, '-f', `parents[]=${main}`, ...(who.name && who.email ? ['-f', `author[name]=${who.name}`, '-f', `author[email]=${who.email}`] : [])));
      if (!made?.sha || await there() !== tip) return false;
      await put('api.patch', `one:${branch}:${made.sha}`, () => gh('api', '-X', 'PATCH', ref, '-f', `sha=${made.sha}`, '-F', 'force=true'));
      return { head: made.sha };
    },
    // The diff text the outbound screen reads for the one commit oneCommit would make: the tree of `commit` on the merge base, with the
    // given message and author, in the format of diff(). Nothing leaves this machine; the commit object stays in the local object store.
    async oneDiff({ commit, base = baseName ?? 'HEAD', message, author, cwd: dir = cwd, remote = cfgRemote }) {
      base = bare(base, remote);
      await fetchBase(base, dir, remote);
      const at = dir ? { cwd: dir } : undefined, git = a => run('git', a, at), up = `refs/remotes/${remote}/${base}`;
      const parent = String(await git(['merge-base', up, commit])).trim();
      const made = String(await git(['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit-tree', `${commit}^{tree}`, '-p', parent, '-m', message])).trim();
      return String(await run('git', [...logArgs(), '-M', '-1', made], { ...(dir && { cwd: dir }), whole: true }));
    },
    // The base branch tip on the remote, as git ls-remote reads it; null when the branch is not there (deleted).
    directPaths: directPaths?.length ? directPaths : null,
    pullRequestsOnly,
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
    // files under them is no stray push (so is one that changes no file), unless it is one of `own`, the step's own commits.
    async strayOnBase(from, to, { own = [] } = {}) {
      if (!to) return [from];
      const c = await compare(from, to);
      // An answer with no status (a spent limit answers a message, an empty answer is null) shows nothing about the move: like a
      // failed read of the base head, that checks nothing.
      if (typeof c?.status !== 'string') return [];
      if (c.status !== 'ahead') return [to];
      const stray = [];
      // The merged pull requests read once, newest first: a merge commit is named in its pull request the moment it merges, while
      // the commit's own pull request list, and a message that names the number (a rebase merge keeps the commit's own message), may not say so.
      let closed;
      const mergedAs = async sha => (closed ??= (await json('api', `${api}/pulls?state=closed&sort=updated&direction=desc&per_page=50`).catch(() => null)) ?? []).some(p => p?.merged_at && p.merge_commit_sha === sha);
      const inRange = new Set((c.commits ?? []).map(x => x.sha));
      const held = async ({ sha, commit, parents }) => {
        // A timed job that pulls a moved base writes a merge commit: GitHub lists that commit's files against its first parent, so
        // the files the other side changed look like the job's own. A merge whose parents are all the start of the move or
        // commits of this same move adds nothing of its own: each parent is judged by itself.
        // A parent older than the start of the move (a commit the base already held) is no push of this move either.
        if (parents?.length > 1 && !own.includes(sha)) {
          let all = true;
          for (const q of parents) {
            if (q?.sha === from || inRange.has(q?.sha)) continue;
            const st = q?.sha ? (await compare(q.sha, from).catch(() => null))?.status : null;
            if (st !== 'ahead' && st !== 'identical') { all = false; break; }
          }
          if (all) return true;
        }
        // A commit's files that GitHub does not answer (a refused read, a spent limit) show nothing about it: like a failed read of
        // the base head, that checks nothing, so the commit is held once the pull request reads below also name none.
        let unread = false;
        if (directPaths?.length && !own.includes(sha)) {
          const files = (await commitOf(sha).catch(() => null))?.files;
          unread = !files;
          if (files && files.every(f => [f.filename, f.previous_filename].filter(Boolean).every(n => directPaths.some(d => underPath(n, d))))) return true;
        }
        const prs = (await json('api', `${api}/commits/${sha}/pulls`)) ?? [];
        if (prs.some(p => p?.merged_at)) return true;
        const named = /\(#(\d+)\)$|^Merge pull request #(\d+) /.exec(String(commit?.message ?? '').split('\n')[0].trim());
        const pr = named && await json('api', `${api}/pulls/${named[1] ?? named[2]}`).catch(() => null);
        return !!((pr?.merged_at && pr.merge_commit_sha === sha) || (await mergedAs(sha))) || unread;
      };
      let loose = [];
      for (const k of c.commits ?? []) if (!(await held(k))) loose.push(k);
      // A pull request merged by rebase is linked to its first commits late (live, 2026-12-24: AST-3623 failed with base-moved for one):
      // the commits left over are read once more after a short wait, and only those still held by no merged pull request are stray.
      if (loose.length && settleMs > 0) {
        await sleep(settleMs);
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
      // A step that rebased or fast-forwarded onto a moved base holds the other writers' commits above `from` too: those are no
      // push of the step. The commits the worktree made itself are the ones its reflog records as a commit, a pick or a merge (a fast-forward onto the moved base is no merge of its own).
      try {
        // The repository's own checkout is shared: timed jobs commit their notes there, so its reflog holds commits that are no step's.
        // Only a worktree made for the run (a linked one) tells which commits a step made.
        const [gd, cd] = (await Promise.all([run('git', ['rev-parse', '--absolute-git-dir'], { cwd: dir }), run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir })])).map(x => String(x).trim());
        if (gd === cd) return [];
        const above = String(await run('git', ['rev-list', '--first-parent', `${from}..HEAD`], { cwd: dir })).split('\n').filter(Boolean);
        const made = new Set(String(await run('git', ['reflog', '--format=%H %gs', 'HEAD'], { cwd: dir })).split('\n')
          .filter(l => /^\w+ (commit|rebase \(pick\)|cherry-pick|merge )/.test(l) && !/: Fast-forward$/.test(l)).map(l => l.split(' ')[0]));
        return above.filter(sha => made.has(sha));
      } catch { return []; }
    },
    async recentMerges(paths, { days = 14, now = Date.now() } = {}) {
      if (!paths?.length) return [];
      const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
      // One list costs four requests and every build that starts asks for it: the same one serves for five minutes.
      if (merges?.since !== since || now - merges.at >= MERGES_MS) {
        const page = range => json('pr', 'list', '--state', 'merged', '--search', `merged:${range}`, '--json', 'number,title,files,mergedAt', '--limit', String(MERGES_PAGE));
        // A full page may hide older merges: ask again up to the time of the oldest merge it holds, until a page is not full.
        // A page that cannot move the bound back (a full page of one second) ends the list: `from` names the date it reaches.
        const all = async () => {
          const seen = new Map();
          let range = `>=${since}`, bound = null, from = null;
          for (;;) {
            const got = (await page(range)) ?? [];
            for (const pr of got) seen.set(pr.number, pr);
            const oldest = got.map(pr => String(pr.mergedAt ?? '')).filter(Boolean).sort()[0];
            if (got.length < MERGES_PAGE || !oldest || oldest.slice(0, 10) <= since) break;
            if (bound !== null && oldest >= bound) { from = oldest.slice(0, 10); break; }
            bound = oldest;
            range = `${since}..${oldest}`;
          }
          const list = [...seen.values()];
          list.from = from;
          return list;
        };
        const at = merges = { since, at: now, list: all() };
        at.list.catch(() => { if (merges === at) merges = null; });
      }
      const prs = await merges.list;
      const hit = f => paths.some(p => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`));
      const found = (prs ?? []).filter(pr => pr.files?.some(f => hit(f.path))).map(({ number, title }) => ({ number, title }));
      if (prs?.from) found.from = prs.from; // the list reaches back only to this date
      return found;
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
// Bounded: the first 20 names, 300 characters each.
export const MAX_FAILED_TESTS = 20;
export function failedTestsIn(log) {
  const lines = lastTry(log).split('\n').map(l => l.replace(/^[^\t\n]*\t[^\t\n]*\t/, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '').replace(/\x1b\[[0-9;]*m/g, '').trimEnd());
  const file = /((?:[\w.@-]+\/)*[\w.@-]+\.(?:test|spec)\.[cm]?[jt]sx?)/;
  const out = [];
  lines.forEach((l, i) => {
    const t = l.trim();
    if (/^not ok \d+ .*#\s*todo\b/i.test(t)) return; // a TAP todo that fails does not fail the suite
    let name = /^✖\s+(.+?)(?:\s+\([\d.]+m?s\))?$/.exec(t)?.[1] ?? /^not ok \d+ - (.+?)(?:\s+#.*)?$/.exec(t)?.[1];
    let at = null;
    // A check script's "FAIL line 1236: crash says its kind: got nil, want ..." names the check by its words, never by the word "line".
    const scripted = /^FAIL line \d+:\s*(.+?)(?::\s+got\b.*)?$/.exec(t);
    if (scripted && !name) name = scripted[1];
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
const STRONG_CAUSE = /^\s*(?:FAIL\b|[✖✕×]|not ok \d+)|AssertionError/;
const PLAIN_EXIT =/Process completed with exit code/;
// The pack check names the kind it refused and a count, never a line ("refused: hostname x10"): the round is told where to look.
const PACK_REFUSAL = /refused: ([a-z][\w -]*?) x\d+/i;
const packHint = kind => `The pack check refused "${kind}" and names no line. Read the lines your branch adds (git diff origin/main...HEAD) for that kind: a "hostname" is a word, a dot and a word in code, a comment or a test (a property read, or a file name), so write the dot escaped or rename it. Then run PR_BODY="..." npm run prepush.`;
// A compile error names no failing test, so the round has nothing to run by path: it is told to build the tests and read main's change.
const COMPILE_ERROR = /error\[E\d+\]|error: could not compile|SyntaxError:|Cannot find module|error TS\d+/;
const COMPILE_HINT = 'The code does not compile, so no test ran. Merge origin/main first: a function or file that main renamed or removed is still used here. Then build the tests of the failing command without running the suite (for Rust `cargo test --no-run`, for TypeScript `tsc --noEmit`, for Node `node --check <file>`) until it builds, and fix every error it names.';
export function failedLogTail(log) {
  const jobs = new Map();
  for (const raw of lastTry(log).split('\n')) {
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
    // A failing test's own lines come first: a passing test that prints "Error: ..." on stderr must not fill the room (OSS-4715).
    const found = lines.slice(0, -LOG_LINES).filter(l => CAUSE_LINE.test(l) && !PLAIN_EXIT.test(l));
    const strong = new Set(found.filter(l => STRONG_CAUSE.test(l)).slice(0, CAUSE_LINES));
    const rest = found.filter(l => !STRONG_CAUSE.test(l)).slice(0, CAUSE_LINES - strong.size);
    const kept = new Set([...strong, ...rest]);
    const cause = found.filter(l => kept.has(l)).slice(0, CAUSE_LINES).map(l => l.slice(0, 200));
    const lead = cause.length ? `${cause.join('\n')}\n...\n` : '';
    let body = lines.slice(-LOG_LINES).join('\n');
    if (head.length + lead.length + body.length > share) body = body.slice(-Math.max(share - head.length - lead.length, 0));
    return head + lead + body;
  }).join('\n');
  const kind = PACK_REFUSAL.exec(text)?.[1];
  const cut = text.length > MAX_LOG ? text.slice(-MAX_LOG) : text;
  if (kind) return `${cut}\n${packHint(kind)}`;
  return COMPILE_ERROR.test(cut) ? `${cut}\n${COMPILE_HINT}` : cut;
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
export const closedEvent = (repo, p, ticketFor) => stored(p.closed_at, { key: `github:${repo}#${p.number}:closed:${p.closed_at ?? ''}`, type: 'pr.closed', ticket: ticketFor(p.head?.ref, p.title, { repo, number: p.number }),
  payload: { repo, number: p.number, branch: p.head?.ref, url: p.html_url } });
// A run of a fork's branch belongs to no ticket: its branch name and title are whatever its author wrote.
const ofFork = r => !!(r.head_repository?.full_name && r.repository?.full_name && r.head_repository.full_name.toLowerCase() !== r.repository.full_name.toLowerCase());
// A finished run of the culprit workflow. Its run-name is `culprit of <sha>`, so the run's name is that, never `culprit`; its file is the sure sign.
export const isCulpritRun = r => /(^|\/)culprit\.yml$/.test(String(r?.path ?? '')) || /^culprit( of |$)/.test(String(r?.name ?? ''));
export const runEvent = (repo, r, ticketFor) => stored(r.updated_at, { key: `github:${repo}:run:${r.id}:${r.run_attempt ?? 1}`, type: 'check.finished', ticket: ofFork(r) ? null : ticketFor(r.head_branch, r.display_title, { repo, numbers: (r.pull_requests ?? []).map(p => p.number) }),
  payload: { repo, name: r.name, path: r.path, run: r.id, attempt: r.run_attempt ?? 1, conclusion: r.conclusion, sha: r.head_sha, branch: r.head_branch, prs: (r.pull_requests ?? []).map(p => p.number), url: r.html_url, ...(ofFork(r) && { fork: true }) } });
export const releaseEvent = (repo, r) => stored(r.published_at, { key: `github:${repo}:release:${r.id}`, type: 'release.published', ticket: null,
  payload: { repo, tag: r.tag_name, url: r.html_url } });

// The messages the engine asks GitHub for (src/webhooks.mjs). A check run is asked for other apps' checks: an Actions job shows in its run.
export const HOOK_EVENTS = ['check_run', 'pull_request', 'push', 'release', 'status', 'workflow_run'];
// What a message says of its repository (src/hook-health.mjs): main: the default branch moved, or a run on it changed.
export function hookTold(kind, body) {
  const repo = body?.repository?.full_name, base = body?.repository?.default_branch;
  if (!repo) return null;
  const none = () => null, say = more => ({ repo, main: false, ...more });
  // key: the stored event this message is about, whether or not the door keeps it, so the poll finding that event is no lost message.
  const keyed = (build, o) => { try { return build(repo, o, none).key; } catch { return undefined; } };
  if (kind === 'pull_request' && body.action === 'closed' && body.pull_request) return say({ key: keyed(body.pull_request.merged ? prEvent : closedEvent, body.pull_request) });
  if (kind === 'release' && body.action === 'published') return say({ key: keyed(releaseEvent, body.release ?? {}) });
  if (kind === 'push') return say({ main: !!base && body.ref === `refs/heads/${base}` });
  if (kind === 'workflow_run') return say({ main: ['completed', 'requested'].includes(body.action) && !!base && body.workflow_run?.head_branch === base,
    ...(body.action === 'completed' && { key: keyed(runEvent, { repository: body.repository, ...body.workflow_run }) }) });
  return say();
}

export function githubHook({ prefix = 'of/', ticketFor = ticketOf(prefix) } = {}) {
  return {
    name: 'github', signature: h => h['x-hub-signature-256'],
    told: (body, { headers }) => hookTold(headers['x-github-event'], body),
    // names: the repositories of the settings (null: any). A message of another one is no event, and one spelled in other letters takes
    // the settings' spelling, so its event has the key the poll gives it. keeps: whether a finished run that is no ticket's and not of
    // the default branch is stored (a proof waits for it); every other one is only heard (told).
    event(body, { headers, names = null, keeps = null }) {
      const kind = headers['x-github-event'], said = body?.repository?.full_name;
      const repo = names ? names().find(n => n.toLowerCase() === String(said).toLowerCase()) : said;
      if (!repo) return null;
      if (kind === 'pull_request' && body.action === 'closed' && body.pull_request?.merged) return prEvent(repo, body.pull_request, ticketFor);
      // One of a ticket closed with no merge: its run waits for it at the check of the landing (src/landing.mjs). Each close is its own event.
      if (kind === 'pull_request' && body.action === 'closed' && body.pull_request) { const ev = closedEvent(repo, body.pull_request, ticketFor); return ev.ticket ? ev : null; }
      if (kind === 'workflow_run' && body.action === 'completed') {
        const r = body.workflow_run, ev = runEvent(repo, { repository: body.repository, ...r }, ticketFor);
        return !keeps || ev.ticket || (!ofFork({ repository: body.repository, ...r }) && r.head_branch === body.repository.default_branch) || isCulpritRun(r) || keeps(repo) ? ev : null;
      }
      if (kind === 'release' && body.action === 'published') return releaseEvent(repo, body.release ?? {});
      return null;
    },
  };
}
