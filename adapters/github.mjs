// The GitHub adapter, through git and the gh CLI. Every gh call goes to the kernel (src/github-kernel.mjs), which picks the
// sign-in, waits on a spent limit and asks a read again only with its ETag.
import { checkRoots, ownRoot } from '../src/roots.mjs';
import { run as outboundRun } from './outbound.mjs';
// The commands of this adapter go through src/outbound.mjs: a refused answer of `gh` or `git` is logged with its target.
const outRun = target => (cmd, args, opts) => outboundRun({ call: cmd === 'git' ? 'git' : 'gh', target }, cmd, args, opts);
import { CLONOMETER_ACTION } from '../src/clonometer-check.mjs';
import { keptFacts, FACT_DAY } from '../src/kept-facts.mjs';
import { StringDecoder } from 'node:string_decoder';
import { logArgs, diffSplitter } from '../src/screen.mjs';
import { foldSaved } from './agent/fold-saved.mjs';
import { picturesCommit, UNFINISHED_MARK } from './agent/remote.mjs';
import { write, refuseSkipped } from '../src/github-write.mjs';
import { classify as classifyError, isRateFault, isServerFault, isMergeRefusal, mainUnread, NO_REBASE_TEXT } from '../src/error-kind.mjs';
import { sleep } from '../src/time.mjs';

export class RateLimited extends Error {
  constructor(retryAt) {
    super(`GitHub API rate limit low; retry after ${new Date(retryAt).toISOString()}`);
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
const touchesWorkflows = files => (files ?? []).some(f => /^\.github\/workflows\//.test(String(f?.path ?? f)));
const SHA = /^[0-9a-f]{40}$/;
// The output of `git diff --name-status -z -M`, as the host's file list names files: { filename, previous_filename? }.
function namedChanges(out) {
  const t = String(out).split('\0'), files = [];
  for (let i = 0; i < t.length - 1;) files.push(/^[RC]/.test(t[i++]) ? { previous_filename: t[i++], filename: t[i++] } : { filename: t[i++] });
  return files;
}
const counted = f => !String(f ?? '').startsWith('docs/changes/');
// The first file of `theirs` (main's changes) that is also one of `mine`, a rename by either name.
const sharedFile = (theirs, mine) => theirs.find(f => (counted(f.filename) && mine.has(f.filename)) || (f.previous_filename && counted(f.previous_filename) && mine.has(f.previous_filename)));
// A read that was refused because a limit is spent, or that says when to try again: never an answer.
const limited = e => !!(e?.rateLimited || e?.retryAt || isRateFault(e));
// An open pull request GitHub has not yet said it can merge or not: it works that out after the first read.
const unsettled = p => p?.state === 'open' && !p.merged && (p.mergeable_state === 'unknown' || p.mergeable_state === null);
const redConclusion = c => !!c && !['success', 'neutral', 'skipped', 'cancelled'].includes(c);
// The run of each workflow that decides, as newest() below picks it: the one started last (a run started again takes a new start
// time and keeps its number), else the highest id. A cancelled run and one still going are red either way not.
const deciding = runs => [...Map.groupBy(runs, r => r.flow).values()].map(rs => rs.toSorted((a, b) => (rs.every(r => r.started) ? b.started - a.started : 0) || b.id - a.id)[0]);
// A few at a time, the answers in the order of the list.
const fewAtOnce = async (list, work, size = 4) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(...await Promise.all(list.slice(i, i + size).map(work)));
  return out;
};
// What prStates keeps between two looks, for the whole process: repository -> Map(number -> what was last read for its head).
const looks = new Map();
// A check that is no Actions run shows in no list of runs: it is read per head, and no more often than this.
const OTHER_CHECKS_MS = 5 * 60_000;
// The first such read of a head moves its next one by up to 9 of these, so they do not all fall due at the same look.
const OTHER_SPREAD_MS = 30_000;

// How long the head and base of a pull request just read serve the next question of the same look (prView near).
const NEAR_MS = 10_000;

// The most bytes of paths one compare command takes: far under the limit of a command line.
const PATH_BATCH_BYTES = 60_000;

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
const HANG_HINT = 'The job was stopped at its time limit, so it has no log: a test or command in it never ends (an open timer, handle or child process, or a wait on a state that never comes). Find what your change added that can hang, make it end, and run each test file by path.';
// The check run id in a check's link: an Actions job (…/runs/1/job/2) or a check run (…/runs/2).
// The logs of failed jobs, read once: a job that ended never changes its log, and a rerun gives its job a new id. One read of a log
// costs four or more requests, and a pull request with a failed check was read again at every look. Kept in order of last use,
// at most LOGS_KEPT characters in all. A log that is empty or not there is not kept: GitHub may still be saving it.
const LOGS_KEPT = 8_000_000;
const MERGES_MS = 5 * 60_000;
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
// GitHub's refusal of a merge that raced another one: it passes by itself (src/steps.mjs waits before it asks again).
export const BASE_MOVED = /base branch was modified/i;

export const NO_CHANGE = 'no-change';
// armMerge's answer when the repo allows no auto-merge and checks still run: the merged wait merges once they pass.
export const MERGE_LATER = 'merge-when-green';

// The host's answer to a rerun of a check run that is still running ("This workflow is already running", "cannot be rerun: it is in progress").
const ALREADY_RUNNING = /already running|cannot be rerun[^\n]*\b(?:in progress|running)\b/i;

const PASSED_RUN = new Set(['success', 'neutral', 'skipped']);
// How long a workflow's missing run is waited for after the head was first seen (a path filter starts none).
const MISSING_RUN_MS = 3 * 60_000;
// A commit of main with no result of a check, once it is this old, is not asked for that check again for as long (newestResult).
const NO_RESULT_MS = 60 * 60_000;
// How long the time GitHub made the repository is kept: one replaced under its name is seen within it.
const CREATED_MS = 60 * 60_000;
// When each head was first seen, for the whole process: the engine builds a new adapter for each look (githubFor), so a map held
// by one adapter would start the 3 minutes again at every look and a path-filtered workflow would hold the merge for ever.
const firstSeen = new Map();

// GitHub's list price per billable minute of a standard runner, by its OS; config github.minuteCost overrides.
const MINUTE_COST = { UBUNTU: 0.008, WINDOWS: 0.016, MACOS: 0.08 };

export function github({ repo, requiredCheck, run: runWith = outRun(repo ?? 'local'), cwd, minuteCost = MINUTE_COST, base: cfgBase, remote: cfgRemote = 'origin', limits = {}, deploy, releaseWorkflow, directPaths, ownRootBranches, settleMs = 5000, readToken, mergeToken, onNote, limiter, keepDir, ...more } = {}) {
  // more.kernel: the engine's kernel. None: one is made here from run, the lenders and keepDir (the folder of the kept answers).
  // limiter: { hold, settle } (src/pr-limit.mjs writeLimiter): every write below takes its turn from it through write() (src/github-write.mjs).
  // A write that goes round write() is refused, and its error names the limiter. With no limiter (a tool with no database) a write is marked only.
  const put = (kind, key, fn, o) => write(limiter, kind, `${repo ?? ''}:${key}`, fn, o).finally(() => near.clear());
  const guarded = refuseSkipped(runWith);
  // onNote(text): told once, for this adapter, when the merge token is refused for access and the login goes on in its place.
  let noted = false;
  // readToken: a lender (one for the process, src/engine.mjs) or the config's { lend, report }. mergeToken: the same, for the merge,
  // the auto-merge and the branch update only (config adapters.github.mergeToken).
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
  const kernel = () => own ??= newKernel({ run: runWith, lend: lenderOf(readToken), lendMerge: lenderOf(mergeToken), keepDir, callMs, ...(grace != null && { grace }) });
  // A write that skipped write() is refused here, before the kernel (it may be another process's).
  const send = refuseSkipped((_, args, opts) => kernel().gh(args, opts));
  const call = (args, opts) => send('gh', args, { ...(repo && { repo }), ...(cwd && { cwd }), ...opts });
  // own: the call goes with the login also when a token is lent (its answer depends on who asks).
  const gh = (...a) => call(a), ghOwn = (...a) => call(a, { own: true });
  // A merge, an armed or disarmed auto-merge and a branch update go with the merge token (the login opened the pull request and pushed
  // the branch, so GitHub credits a squash to it); the kernel falls back to the login, and refuses to for a refusal of the merge itself.
  // A pull request that changes a workflow file (the app may not) goes with the login.
  const mergeNote = () => { if (!noted && onNote) { noted = true; try { onNote(`The merge app has no access to ${repo ?? 'the repository'}: the login merges instead.`); } catch {} } };
  const ghMerge = (args, { workflows = false } = {}) => call(args, { merge: true, workflows, onNote: mergeNote });
  const json = async (...a) => JSON.parse((await gh(...a)) || 'null');
  // A fact about main that many runs ask at once: the kernel answers it from one call for up to a minute (SHARE_MS). Never a pull
  // request's head or checks.
  const SHARED = { shared: true };
  const sharedJson = async path => JSON.parse((await call(['api', path], SHARED)) || 'null');
  // A REST read by path. opts.fresh: join no read already in hand (the reads right before a merge).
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
  const checkRunsAt = (ref, query = '', opts) => paged(`${api}/commits/${ref}/check-runs?${query}per_page=100`, 'check_runs', opts);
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
    let p = had && Date.now() - had.at < NEAR_MS ? had.p : await get(`${api}/pulls/${number}`, how);
    // settle: a second and a third look while GitHub has not worked out whether it merges.
    for (let again = 0; settle && again < 2 && unsettled(p); again++) {
      await sleep(unknownMs);
      p = await get(`${api}/pulls/${number}`, how);
    }
    if (!p) return p;
    if (p !== had?.p) { if (near.size > 200) near.clear(); near.set(String(number), { at: Date.now(), p }); }
    opts = how;
    const files = wanted.includes('files') ? (await restFiles(number)).map(path => ({ path })) : undefined;
    const sha = p.head?.sha, checks = wanted.includes('statusCheckRollup') && sha;
    const runs = checks ? await checkRunsAt(sha, '', opts) : [];
    const statuses = checks ? await paged(`${api}/commits/${sha}/status?per_page=100`, 'statuses', opts) : [];
    const up = x => (x == null ? x : String(x).toUpperCase());
    // newest() groups checks by workflow, and a check run does not name its workflow. With more than one run at the head the list of
    // runs names each; a run it does not name stands alone, so none of its checks is dropped for another run's.
    const runNumber = r => /\/runs\/(\d+)/.exec(r.details_url ?? '')?.[1]; // as newest() reads it
    const ids = new Set(runs.map(runNumber).filter(Boolean));
    let flows = new Map();
    if (ids.size > 1) {
      const list = (await spentAsNone(() => get(`${api}/actions/runs?head_sha=${sha}&per_page=100`, opts)))?.workflow_runs ?? [];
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
        ...runs.map(r => ({ __typename: 'CheckRun', name: r.name, status: up(r.status), conclusion: up(r.conclusion), detailsUrl: r.details_url, startedAt: r.started_at, workflowName: flow(runNumber(r)) })),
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
  // The tip of each branch on the remote: from git where there is a checkout, else one read each.
  const tipsOf = async branches => {
    const tips = new Map();
    if (await checkout()) {
      try {
        for (const line of String(await git('ls-remote', cfgRemote, ...branches.map(b => `refs/heads/${b}`))).split('\n')) {
          const [sha, ref] = line.split('\t');
          if (ref) tips.set(ref.replace(/^refs\/heads\//, ''), sha);
        }
      } catch { /* asked below */ }
    }
    for (const b of branches) if (!tips.has(b)) tips.set(b, (await get(`${api}/commits?sha=${encodeURIComponent(b)}&per_page=1`))?.[0]?.sha ?? null);
    return tips;
  };
  const sharedWithMain = async (head, base) => sharedFile(await changes(`${head}...${base}`), new Set((await changes(`${base}...${head}`)).map(f => f.filename)));
  const hasCommit = sha => git('cat-file', '-e', `${sha}^{commit}`);
  // One fetch brings every base and pull head of a look. A ref that is not there fails it whole: then each is fetched by itself.
  const fetchPulls = async wants => {
    const specs = new Set(wants.flatMap(w => [`+refs/heads/${w.base}:refs/remotes/${cfgRemote}/${w.base}`, `+refs/pull/${w.number}/head:refs/remotes/${cfgRemote}/pull/${w.number}`]));
    try { await git('fetch', '--quiet', cfgRemote, ...specs); }
    catch { for (const w of wants) await fetchPull(w.number, w.base).catch(() => {}); }
  };
  // Whether merging `head` into `tip` conflicts, and a file both changed: { conflict, clash }, or null when it cannot be told now.
  // merge-tree also exits 1 for a commit that is not here, so both are looked for first. Without them the host says whether it
  // merges, and the shared file is left to mainClash: `blind`, so the look wakes an armed one to ask it. `unknown`: the checkout failed
  // this once (a fetch, a locked ref), so the next look tries it again; the host is asked once for a tip (`told`).
  const againstMain = async ({ number, tip, head }, here, told = false) => {
    if (here) {
      try {
        await hasCommit(tip);
        await hasCommit(head);
        const conflict = await git('merge-tree', '--write-tree', tip, head).then(() => false, e => { if (e?.code === 1) return true; throw e; });
        return { conflict, clash: (await sharedWithMain(head, tip))?.filename ?? null };
      } catch { /* the host is asked */ }
    }
    if (here && told) return { unknown: true };
    const m = (await get(`${api}/pulls/${number}`))?.mergeable;
    if (here) return { unknown: true, ...(typeof m === 'boolean' && { conflict: !m, told: tip }) };
    return typeof m === 'boolean' ? { conflict: !m, clash: null, blind: true } : null;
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
  // protection when the rules name none), and the answer is kept for a day. opts.fresh (right before a merge) always reads them. A read
  // that fails gives the last answer, or none, and is not kept. `requiredRead` throws on a fault; `requiredChecks` never does.
  const lastRules = branch => facts.get(repo, `rules:${branch ?? baseName ?? facts.get(repo, 'info')?.value.default_branch}`)?.value ?? [];
  const requiredRead = async (onBranch, opts) => {
    if (requiredCheck) return [requiredCheck];
    const branch = onBranch ?? await mainName();
    if (!branch) return [];
    const had = opts?.fresh ? null : facts.get(repo, `rules:${branch}`, FACT_DAY);
    if (had) return had.value;
    const names = new Set();
    for (const r of [(await get(`${api}/rules/branches/${encodeURIComponent(branch)}`, opts)) ?? []].flat())
      if (r?.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks ?? []) if (c?.context) names.add(c.context);
    if (!names.size) {
      try {
        const p = await get(`${api}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`, opts);
        for (const c of [...(p?.contexts ?? []), ...(p?.checks ?? []).map(x => x?.context)]) if (c) names.add(c);
      } catch (e) { if (!/HTTP 404|not protected|not enabled/i.test(String(e?.message ?? e))) throw e; }
    }
    return facts.set(repo, `rules:${branch}`, [...names]);
  };
  const requiredChecks = async branch => { try { return await requiredRead(branch); } catch { return lastRules(branch); } };
  const finishedOf = runs => runs.filter(r => String(r.status).toLowerCase() === 'completed' && String(r.conclusion).toLowerCase() !== 'cancelled').sort((a, b) => b.id - a.id)[0] ?? null;
  // The runs of one named check at a commit, for a caller that asks for each of `names` in turn: with more than one name the commit's
  // whole list is read, once, not one read for each name.
  const runsByName = (sha, names, opts) => {
    let whole;
    return async name => (names.length > 1 ? (await (whole ??= checkRunsAt(sha, '', opts))).filter(r => r.name === name) : checkRunsAt(sha, `check_name=${encodeURIComponent(name)}&`, opts));
  };
  // The newest finished run of each named check at a commit (a cancelled run is no result): { name, run } for each, run null when none.
  // kept: what was kept of the commit, by check name; keep(name, what): told each answer that may be kept.
  const finishedAt = async (sha, names, opts, { kept, keep, old } = {}) => {
    const out = [], read = runsByName(sha, names, opts);
    for (const name of names) {
      const k = kept?.[name];
      if (k?.run || k?.none > Date.now()) { out.push({ name, run: k.run ?? null, empty: !!k.empty }); keep(name, k); continue; }
      const runs = await read(name), run = finishedOf(runs);
      out.push({ name, run, empty: !runs.length });
      if (!keep) continue;
      if (run && PASSED_RUN.has(String(run.conclusion).toLowerCase())) { if (runs.every(r => String(r.status).toLowerCase() === 'completed')) keep(name, { run: { id: run.id, status: run.status, conclusion: run.conclusion, details_url: run.details_url, html_url: run.html_url } }); }
      else if (!run && old && runs.every(r => String(r.status).toLowerCase() === 'completed')) keep(name, { none: Date.now() + NO_RESULT_MS, ...(!runs.length && { empty: true }) });
    }
    return out;
  };
  // See mainRun: the one read of the newest finished result, shared by the repair and by the hold on a merge.
  // A failed commit the culprit answer called "did not repeat" is cleared ({ sha, id }: the newest failed run the engine had seen): its
  // failed runs up to that id count as passed. A later failed run of it has a higher id and counts again (src/main-red.mjs).
  let clearedMain = null;
  // A passed result of a commit that is no longer the newest is kept in the database, and so is, for an hour, that an older commit has none
  // (the commits under the last one of a push). Always read: the newest commit, a commit whose check failed or still runs (a rerun ends it),
  // the commit an event names (opts.live), and with opts.fresh (the read a merge is decided by) every commit.
  const newestResult = async (branch, names, { live, ...opts } = {}) => {
    const was = opts.fresh ? null : facts.get(repo, `results:${branch}`)?.value ?? {}, now = {};
    const got20 = await get(`${api}/commits?sha=${encodeURIComponent(branch)}&per_page=20`, opts), list = Array.isArray(got20) ? got20 : [];
    const tip = list[0]?.sha;
    // A page with no run of the check at all (the repository does not run it there) is kept for its newest commit: nothing is asked
    // again until main moves. An event that names a commit, and the read before a merge, read all the same.
    const bare20 = `norun:${branch}`, asks = JSON.stringify(names);
    if (was && !live && tip) { const had = facts.get(repo, bare20)?.value; if (had?.tip === tip && had.names === asks) return null; }
    let empty = true;
    // Only the commits of this list stay kept, in its order, so a look that learned nothing writes nothing.
    const keepAll = () => {
      const next = Object.fromEntries(list.filter(c => now[c.sha]).map(c => [c.sha, now[c.sha]]));
      if (was && JSON.stringify(was) !== JSON.stringify(next)) facts.set(repo, `results:${branch}`, next);
    };
    if (was) for (const c of list) if (was[c.sha]) now[c.sha] = was[c.sha];
    for (const c of list.slice(0, 20)) {
      const made = Date.parse(c.commit?.committer?.date ?? ''), old = c.sha !== tip && Date.now() - made > NO_RESULT_MS;
      if (c.sha === tip || c.sha === live) delete now[c.sha]; // read again: what was kept of it no longer stands
      const got = await finishedAt(c.sha, names, opts, was ? { kept: now[c.sha], keep: (name, what) => { now[c.sha] = { ...now[c.sha], [name]: what }; }, old } : {});
      empty &&= got.every(g => g.empty);
      const cleared = g => clearedMain?.sha === c.sha && (clearedMain.id == null || Number(g.run.id) <= Number(clearedMain.id));
      const bad = got.find(g => g.run && !PASSED_RUN.has(String(g.run.conclusion).toLowerCase()) && !cleared(g));
      const done = bad ? bad.run : got.every(g => g.run) ? got[0].run : null;
      const passedByClear = !bad && done && !PASSED_RUN.has(String(done.conclusion).toLowerCase());
      if (done) keepAll();
      if (done) return { sha: c.sha, base: branch, tip, conclusion: passedByClear ? 'success' : String(done.conclusion).toLowerCase(), name: bad?.name ?? null, run: runIdOf(done.details_url) ?? null, id: done.id ?? null, url: done.html_url ?? done.details_url };
    }
    keepAll();
    if (was && tip) { if (empty) facts.set(repo, bare20, { tip, names: asks }); else facts.drop(repo, bare20); }
    return null;
  };
  // The checks that count for a pull request: the required ones, less each failing check whose newest run on the base branch's
  // head failed too. A check red on main is not the branch's fault: it never sends the build to a fix round, which cannot make it
  // green, and never holds the merge. The base is read only when a check fails.
  const gated = async (rollup, base, all = false, opts) => {
    // A merge counts every check, named as required or not: a red one beside the required ones holds it too.
    const names = all ? [] : await requiredChecks(base);
    const checks = newest(names.length ? (rollup ?? []).filter(c => names.includes(c.name ?? c.context)) : (rollup ?? [])), { failing } = summarizeChecks(checks);
    if (!failing.length || !base) return checks;
    const last = new Map();
    for (const r of await checkRunsAt(base, '', opts?.fresh ? opts : SHARED)) if (r?.name && !(last.get(r.name)?.id > r.id)) last.set(r.name, r);
    const red = new Set(failing.filter(n => { const r = last.get(n); return r && String(r.status).toLowerCase() === 'completed' && !['success', 'neutral', 'skipped'].includes(String(r.conclusion).toLowerCase()); }));
    return red.size ? checks.filter(c => !red.has(c.name ?? c.context)) : checks;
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
  // The workflow files of the commit that run on a pull request: each starts a run for the head, unless its path filter leaves it out.
  const prWorkflows = async sha => {
    const git = (...a) => run('git', a, cwd ? { cwd } : undefined);
    const found = [];
    for (const f of String(await git('ls-tree', '-r', '--name-only', sha, '--', '.github/workflows')).split('\n').filter(f => /\.ya?ml$/.test(f)))
      if (/\bpull_request/.test(String(await git('show', `${sha}:${f}`)))) found.push(f);
    return found;
  };
  // firstSeen (above): a workflow whose run is still missing 3 minutes after the head was first seen is taken as left out by its path filter.
  // The workflow runs of a head, newest of each workflow file: null when the answer holds no list (then only the checks speak).
  const runsOf = async (sha, opts) => {
    const list = (await get(`${api}/actions/runs?head_sha=${sha}&per_page=100`, opts))?.workflow_runs;
    if (!Array.isArray(list)) return null;
    const by = new Map();
    for (const r of list) { const k = String(r.path ?? r.name).replace(/@.*$/, ''); if (!(by.get(k)?.id > r.id)) by.set(k, r); }
    return by;
  };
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
  // Whether every commit on the pull request's head that the engine did not push (and the base does not hold) was made by the
  // repository owner's own login, as GitHub names the author. The owner pushing to the branch is no stranger: that head is merged
  // once its checks pass, and GitHub still refuses the merge if it moves after the read. A commit with no login, or any other
  // login, is foreign and keeps the pull request refused.
  const ENGINE_EMAIL = 'noreply@outcome-factory.invalid';
  const ownerOnTop = async (ours, p, number) => {
    const git = (...a) => run('git', a, cwd ? { cwd } : undefined);
    try {
      const owner = String(repo ?? '').split('/')[0].toLowerCase();
      if (!owner) return false;
      const b = bare(p.baseRefName ?? baseName ?? 'HEAD', cfgRemote);
      await git('fetch', '--quiet', cfgRemote, p.headRefOid, `+${b === 'HEAD' ? 'HEAD' : `refs/heads/${b}`}:refs/remotes/${cfgRemote}/${b}`);
      await git('merge-base', '--is-ancestor', ours, p.headRefOid);
      const added = String(await git('rev-list', p.headRefOid, '--not', ours, `refs/remotes/${cfgRemote}/${b}`)).split('\n').filter(Boolean);
      if (!added.length || added.length > 50) return false;
      const by = new Map((await paged(`${api}/pulls/${number}/commits?per_page=100`) ?? []).map(c => [c.sha, String(c.author?.login ?? '').toLowerCase()]));
      // A step on another machine commits as the engine's own identity, which GitHub names no login for (author and committer both).
      // A merge of the base into the branch (GitHub's update, or a step's own) adds nothing the base does not hold.
      const rows = String(await git('log', '--format=%H%x00%ae%x00%ce%x00%P', p.headRefOid, '--not', ours, `refs/remotes/${cfgRemote}/${b}`)).split('\n').filter(Boolean).map(l => l.split('\0'));
      const mine = new Set();
      for (const [sha, a, c, parents] of rows) {
        const ps = parents.split(' ').filter(Boolean);
        const clean = ps.length === 2 && await git('merge-base', '--is-ancestor', ps[1], `refs/remotes/${cfgRemote}/${b}`).then(() => true, () => false);
        const baseMerge = clean && String(await git('merge-tree', '--write-tree', ps[0], ps[1]).catch(() => '')).trim().split('\n')[0] === String(await git('rev-parse', `${sha}^{tree}`)).trim();
        if (baseMerge || (a === ENGINE_EMAIL && c === ENGINE_EMAIL)) mine.add(sha);
      }
      return added.every(sha => by.get(sha) === owner || (!by.get(sha) && mine.has(sha)));
    } catch { return false; }
  };
  const openPulls = () => paged(`${api}/pulls?state=open&per_page=100`);
  // The merge methods GitHub takes: the repository's flags, less what a ruleset of the base branch leaves out (a ruleset can
  // allow rebase only while the flags still say squash). The flags are read with the login: GitHub shows them only to a token that
  // may push. Kept a day; an answer that could not be read whole stays with this adapter only. A method GitHub refused by name is
  // left out for a day, and both are read again.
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
  const refusedMethods = () => Object.entries(facts.get(repo, 'refused-methods')?.value ?? {}).filter(([, at]) => Date.now() - at < FACT_DAY);
  const refuseMethod = m => {
    facts.set(repo, 'refused-methods', Object.fromEntries([...refusedMethods(), [m, Date.now()]]));
    facts.drop(repo, 'methods');
    methods = undefined;
  };
  const allowed = async () => {
    const all = facts.get(repo, 'methods', FACT_DAY)?.value ?? await (methods ??= readMethods().catch(e => { methods = undefined; throw e; }));
    const refused = new Set(refusedMethods().map(([m]) => m)), left = all.filter(m => !refused.has(m));
    return left.length ? left : all;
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
        if (!text(await json('api', `${api}/contents/${f.path}?${ref}`)).includes(CLONOMETER_ACTION)) continue;
        const run = (await json('api', `${api}/actions/workflows/${encodeURIComponent(f.name)}/runs?status=completed&per_page=1`))?.workflow_runs?.[0];
        seen.workflows.push({ path: f.path, conclusion: run?.conclusion ?? null });
      }
      seen.readme = text(await json('api', `${api}/readme?${ref}`).catch(missing));
      return seen;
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
      return String(own).split('\n').some(l => l.startsWith('+'));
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
    // The open pull requests whose head is this commit (same shape as pullHead): a run whose work a pull request on another branch already holds.
    async pullsAtCommit(sha) {
      const got = await get(`${api}/commits/${sha}/pulls?per_page=100`);
      return (Array.isArray(got) ? got : []).filter(p => p.state === 'open' && p.head?.sha === sha)
        .map(p => ({ number: p.number, url: p.html_url, state: 'open', branch: p.head.ref, head: p.head.sha, fork: !!p.head.repo && p.head.repo.full_name !== p.base?.repo?.full_name }));
    },
    // A pull request by number, for the one a ticket says to continue: its state, branch and whether it comes from a fork. Null when unread.
    async pullHead(number) {
      const p = await get(`${api}/pulls/${number}`);
      if (!p?.head) return null;
      return { number: p.number, url: p.html_url, state: p.merged_at || p.merged ? 'merged' : p.state, branch: p.head.ref, head: p.head.sha, fork: !!p.head.repo && p.head.repo.full_name !== p.base?.repo?.full_name };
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
        out.push({ type: 'pr', id: p.number, at: at(p.created_at), mark: head.startsWith(prefix) || head.startsWith('review/') ? `branch ${head}` : '' });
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
    // Every open pull request, whoever pushed it: its head commit and base, and the status contexts its head already carries
    // (the screen's status sweep, src/engine.mjs, screens a head that lacks its context).
    async prHeads() {
      // Only the statuses are read for each head (free while unchanged): the screen posts its context as a status.
      return fewAtOnce(await openPulls(), async p => ({ number: p.number, branch: p.head?.ref, commit: p.head?.sha, base: p.base?.ref,
        contexts: (await paged(`${api}/commits/${p.head?.sha}/status?per_page=100`, 'statuses')).map(c => c.context) }));
    },
    // For each wanted pull request { number, signature, main, closed, conflict, failed, clash }: main is the base branch's tip,
    // signature holds what a merge wait reacts to (state, head, armed, every workflow run of the head, whether it conflicts, the
    // other checks, and a file that both it and main changed). A run that goes from queued to started is no change: nothing can be
    // done with it, and each change starts a job that reads the pull request again. It does not change because main moved alone (except for an armed
    // one whose shared file cannot be told here: then once for each new tip of its base), or
    // because the host has not yet worked out whether it merges. Not open any more: 'closed'. failed: a run or check of the head
    // ended in failure. One that could not be read is left out. Conflict and shared file are worked out once for each tip and head, from the checkout where there is one.
    // others: the numbers a message told of another check for, whose own reads are then made now.
    async prStates(numbers = [], { others: toldOthers = [] } = {}) {
      if (!numbers.length) return [];
      const open = await openPulls();
      const recent = (await get(`${api}/actions/runs?per_page=100`))?.workflow_runs ?? [];
      const main = await mainName();
      const found = new Map(open.map(p => [p.number, p]));
      const tips = await tipsOf([...new Set([main, ...numbers.map(n => found.get(n)?.base?.ref)].filter(Boolean))]);
      const known = looks.get(api) ?? looks.set(api, new Map()).get(api);
      const moved = [];
      for (const number of numbers) {
        const p = found.get(number);
        if (!p) { known.delete(number); continue; }
        const head = p.head?.sha, base = p.base?.ref, tip = tips.get(base);
        let k = known.get(number);
        if (k?.head !== head) known.set(number, k = { head, runs: new Map(), conflict: false, clash: null, blind: false, at: null, told: null, misses: 0, others: [], otherFailed: false, otherAt: -Infinity });
        if (tip && k.at !== tip) moved.push({ number, base, tip, head });
      }
      const here = moved.length > 0 && await checkout();
      if (here) await fetchPulls(moved);
      const changed = new Map(moved.map(w => [w.number, w]));
      const one = async number => {
        const p = found.get(number), at = tips.get(main) ?? null;
        if (!p) return { number, signature: 'closed', main: at, closed: true, conflict: false, failed: false, clash: null };
        const k = known.get(number), head = k.head, want = changed.get(number);
        let runs = recent.filter(r => r.head_sha === head);
        // The newest 100 runs of the repository can have left this head behind: then its own runs are asked (free while unchanged).
        if (!runs.length || [...k.runs.values()].some(v => v.status !== 'completed' && !runs.some(r => r.id === v.id)))
          runs = (await get(`${api}/actions/runs?head_sha=${head}&per_page=100`))?.workflow_runs ?? [];
        for (const r of runs) k.runs.set(r.id, { id: r.id, flow: flowOf(r), status: r.status, conclusion: r.conclusion ?? null, attempt: r.run_attempt ?? 1, started: Date.parse(r.run_started_at ?? '') || 0 });
        if (want) {
          const got = await againstMain(want, here, k.told === want.tip);
          // Not known: the last clash stands and the next look tries again. After three such looks an armed one is woken to ask mainClash.
          if (got?.unknown) Object.assign(k, { conflict: got.conflict ?? k.conflict, told: got.told ?? k.told, misses: k.misses + 1, blind: k.blind || k.misses >= 2 });
          else k.blind = !got || !!got.blind;
          if (got && !got.unknown) Object.assign(k, { conflict: got.conflict, clash: got.clash, at: want.tip, misses: 0 });
        }
        // Checks that are no Actions run (another app's check runs, commit statuses) are in no list of runs. Their two reads are per
        // head and count whenever an Actions job of the head moves, so they are made at most every 5 minutes, not at each look.
        if (Date.now() - k.otherAt >= OTHER_CHECKS_MS || toldOthers.includes(number)) {
          const checks = (await checkRunsAt(head)).filter(c => c.app?.slug !== 'github-actions');
          const statuses = await paged(`${api}/commits/${head}/status?per_page=100`, 'statuses');
          Object.assign(k, {
            others: [...checks.map(c => [c.name, c.status, c.conclusion ?? null]), ...statuses.map(c => [c.context, c.state])].map(c => JSON.stringify(c)).sort(),
            otherFailed: checks.some(c => redConclusion(c.conclusion)) || statuses.some(c => c.state === 'failure' || c.state === 'error'),
            otherAt: Date.now() + (k.otherAt === -Infinity ? (number % 10) * OTHER_SPREAD_MS : 0),
          });
        }
        const all = [...k.runs.values()].sort((a, b) => (a.flow === b.flow ? a.id - b.id : a.flow < b.flow ? -1 : 1));
        const unseen = p.auto_merge && k.blind ? tips.get(p.base?.ref) : null;
        return { number, signature: JSON.stringify(['open', head, !!p.auto_merge, all.map(v => [v.flow, v.id, v.status === 'completed' ? 'completed' : 'open', v.conclusion, v.attempt]), k.conflict, k.others, k.clash, ...(unseen ? [unseen] : [])]), main: at,
          closed: false, conflict: k.conflict, failed: k.otherFailed || deciding(all).some(v => redConclusion(v.conclusion)), clash: k.clash };
      };
      // One that cannot be read is left out, so the others are still told; a spent limit stops the look, and so does a fault of every one.
      let fault = null;
      const read = (await fewAtOnce(numbers, n => one(n).catch(e => { if (limited(e)) throw e; fault ??= e; return null; }))).filter(Boolean);
      if (fault && !read.length) throw fault;
      return read;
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
    async reopenPr(number) { await put('pr.reopen', `reopen:${number}`, () => gh('pr', 'reopen', String(number))); },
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
    // Only whether a pull request is 'open', 'merged' or 'closed': one read, with no look at its checks or whether it merges.
    async prState(number) { const p = await prView(number, 'state'); return p ? String(p.state).toLowerCase() : null; },
    // The pull request in no host's words, so another host could fit; state is 'open', 'merged' or 'closed'.
    async pr(number) {
      const p = await prView(number, 'state,mergeable,mergeStateStatus,unknown,statusCheckRollup,headRefName,headRefOid,baseRefName,autoMergeRequest,changedFiles', { settle: true });
      if (!p) return p;
      const rollup = await gated(p.statusCheckRollup, p.baseRefName);
      const { failing, pending } = summarizeChecks(rollup);
      // A required check with no entry at the head never started: it is in neither list, so the wait names it here.
      const seen = new Set((p.statusCheckRollup ?? []).map(c => c.name ?? c.context));
      const absent = (await requiredChecks(p.baseRefName)).filter(n => !seen.has(n));
      // An aggregate job reports only after the jobs it needs end: while another check of the head still runs, it is waited for, never "never started".
      const others = absent.length ? summarizeChecks(p.statusCheckRollup ?? []).pending : [], running = others.length > 0;
      const missing = running ? [] : absent;
      // unknown: GitHub still had not said whether it merges, so conflicting and behind are no answer yet.
      return { state: String(p.state).toLowerCase(), conflicting: p.mergeable === 'CONFLICTING', behind: p.mergeStateStatus === 'BEHIND', ...(p.unknown && { unknown: true }),
        checks: { failing, pending: running ? [...pending, ...absent] : pending, ...(running && { running: others }), ...(missing.length && { missing }), cancelled: [...new Set(cancelledOf(failing.length ? newest(p.statusCheckRollup) : rollup))] }, branch: p.headRefName, head: p.headRefOid,
        // Whether the host still holds an armed merge, and how many files differ from the base: undefined when the host did not say.
        ...('autoMergeRequest' in p && { armed: !!p.autoMergeRequest }), ...(Number.isInteger(p.changedFiles) && { changed: p.changedFiles }) };
    },
    // The first file of the pull request that main changed since the main commit the branch holds (the one its checks ran on, at the
    // latest): { file, pr } with pr the number of the pull request that changed it (null when the commit names none), or null when
    // no file is shared. Files under docs/changes/ never count: each change adds its own. A compare that cannot be read throws.
    async mainClash(number) {
      const p = await prView(number, 'baseRefName,headRefOid,state', { near: true });
      if (!p?.headRefOid) throw new Error(`pull request ${number} could not be read`);
      const prOf = message => Number(/\(#(\d+)\)/.exec(String(message ?? '').split('\n')[0])?.[1]) || null;
      const touches = (files, name) => files.some(f => f.filename === name || f.previous_filename === name);
      const here = await pullHere(number, p);
      if (here) {
        try {
          const hit = await sharedWithMain(here.head, here.base);
          if (!hit) return null;
          for (const sha of String(await git('rev-list', `${here.head}..${here.base}`)).split('\n').filter(Boolean))
            if (touches(await changes(`${sha}^1`, sha), hit.filename)) return { file: hit.filename, pr: prOf(await git('log', '-1', '--format=%s', sha)) };
          return { file: hit.filename, pr: null };
        } catch { /* the host is asked */ }
      }
      const mine = new Set(await restFiles(number));
      const cmp = await json('api', `${api}/compare/${p.headRefOid}...${p.baseRefName}`);
      if (!cmp || !Array.isArray(cmp.files)) throw new Error(`main could not be compared with pull request ${number}`);
      const hit = sharedFile(cmp.files, mine);
      // A compare cuts its file list at 300: past that the shared files cannot be told, so the pull request is tested again.
      if (!hit) return cmp.files.length >= 300 ? { file: 'more than 300 files', pr: null } : null;
      let pr = null;
      for (const c of [...(cmp.commits ?? [])].reverse()) {
        const files = (await commitOf(c.sha).catch(() => null))?.files ?? [];
        if (touches(files, hit.filename)) { pr = prOf(c.commit?.message); break; }
      }
      return { file: hit.filename, pr };
    },
    // True when the pull request's branch lacks commits of its base: a red check on it may be one the base has fixed since.
    async behindBase(number) {
      const p = await prView(number, 'baseRefName,headRefOid,state', { near: true });
      if (!p) return false;
      const here = await pullHere(number, p);
      if (here) try { return String(await git('rev-list', '-n', '1', `${here.head}..${here.base}`)).trim() !== ''; } catch { /* the host is asked */ }
      return (((await json('api', `${api}/compare/${p.baseRefName}...${p.headRefOid}`))?.behind_by) ?? 0) > 0;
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
            const notes = ((await json('api', `${api}/check-runs/${id}/annotations`)) ?? []).map(a => String(a?.message ?? '')).filter(m => TIME_LIMIT.test(m));
            if (notes.length) cut.push(`== ${c.name ?? c.context}\n${[...new Set(notes)].join('\n').slice(0, 300)}\n${HANG_HINT}`);
          } catch { /* no annotations: the round goes without them */ }
        }
        text = cut.join('\n');
      }
      return text;
    },
    // A head no workflow ever started a run for (the push event was lost): closing and reopening the pull request sends the
    // pull_request event again. Done only when the host holds no run at all for the head; true when it was done.
    async startChecks(number) {
      const p = await prView(number, 'headRefOid,state');
      if (!p?.headRefOid || String(p.state).toUpperCase() !== 'OPEN') return false;
      const runs = await runsOf(p.headRefOid);
      if (!runs || runs.size) return false;
      await put('pr.close', `restart:${number}:${p.headRefOid}`, () => gh('pr', 'close', String(number)));
      await put('pr.reopen', `reopen:${number}:${p.headRefOid}`, () => gh('pr', 'reopen', String(number)));
      return true;
    },
    async rerunFailed(number) {
      const rollup = await rollupOf(number);
      const { failing } = summarizeChecks(rollup);
      const runs = new Set((rollup ?? []).filter(c => failing.includes(c.name ?? c.context)).map(c => runIdOf(c.detailsUrl)).filter(Boolean));
      for (const id of runs) await rerunRun(id);
    },
    // A check that still runs an hour after the merge was held (a lost runner): its run is cancelled and started again, once for each head.
    async restartStuck(number) {
      const { pending } = summarizeChecks(await rollupOf(number));
      const ids = new Set((await rollupOf(number) ?? []).filter(c => pending.includes(c.name ?? c.context)).map(c => runIdOf(c.detailsUrl)).filter(Boolean));
      for (const id of ids) {
        await put('run.cancel', `cancel:${id}`, () => gh('run', 'cancel', id));
        try { await put('run.restart', `restart:${id}`, () => gh('run', 'rerun', id)); } catch (e) { if (!ALREADY_RUNNING.test(String(e?.message ?? e))) throw e; }
      }
      return ids.size;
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
    // `at`: the head commit a group check read (src/merge-group.mjs); a pull request with another head is refused.
    async merge(number, { auto = false, method, repair = false, at } = {}) {
      method ??= (await allowed())[0];
      const p = await prView(number, 'title,state,headRefName,headRefOid,baseRefName,isCrossRepository,changedFiles,statusCheckRollup', { fresh: true });
      const refuse = (why, more = { kind: 'refused' }) => { throw Object.assign(new Error(`pull request ${number} not merged: ${why}`), more); };
      if (p?.state === 'MERGED') return 'merged';
      if (p?.state === 'CLOSED') refuse('it is closed');
      if (p?.isCrossRepository) refuse('it comes from a fork');
      if (at && p?.headRefOid !== at) refuse(`its head ${p?.headRefOid} is not the one its group check read (${at})`, { kind: 'refused', faultCause: 'head-moved' });
      // A pull request with no changed file merges nothing: it repeats work main already holds.
      if (p?.changedFiles === 0) refuse('it changes no files', { kind: 'refused', faultCause: 'pr-empty' });
      // A run on another machine leaves the branch here only as the remote's copy (refs/remotes), which the engine fetched after the push.
      const tipOf = ref => run('git', ['rev-parse', '--verify', ref], cwd ? { cwd } : undefined).then(t => String(t).trim(), () => '');
      let ours = await tipOf(`refs/heads/${p?.headRefName}`) || await tipOf(`refs/remotes/${cfgRemote}/${p?.headRefName}`);
      // No copy at all (the engine's fetch after the push was lost or came late): read the branch from the remote once, as that fetch does.
      if (!ours && p?.headRefName) {
        await git('fetch', '--quiet', cfgRemote, `+refs/heads/${p.headRefName}:refs/remotes/${cfgRemote}/${p.headRefName}`).catch(() => {});
        ours = await tipOf(`refs/remotes/${cfgRemote}/${p.headRefName}`);
      }
      // A pull request brought up to date (updateBranch) has GitHub's merge of the base as its head: that head is ours too.
      if (ours && p?.headRefOid && ours !== p.headRefOid && (await updatedFrom(ours, p.headRefOid, p.baseRefName) || await rebasedFrom(ours, p.headRefOid, p.baseRefName) || await updatedAfterRebase(ours, p.headRefOid, p.baseRefName))) ours = p.headRefOid;
      // The pictures commit of a step on another machine (./agent/remote.mjs) is lifted off the branch when the engine fetches it. One
      // still on top (that fetch came after this pull request was opened, or its push back was lost) is no foreign commit: the branch
      // goes back to the engine's own tip, and the merge waits for the checks of that head.
      if (ours && p?.headRefOid && ours !== p.headRefOid && await picturesOnTop(ours, p)) refuse(`its head ${p.headRefOid} held only the pictures of a step on top of the engine's push: the branch is back on the commit under them, and the merge waits for its checks`, { kind: 'transient', notGreen: true, head: ours });
      if (ours && p?.headRefOid && ours !== p.headRefOid && await ownerOnTop(ours, p, number)) ours = p.headRefOid;
      if (!ours || ours !== p?.headRefOid) refuse(`its head ${p?.headRefOid} is not the commit the engine pushed (${ours || 'none'})`, { kind: 'refused', faultCause: 'head-moved' });
      // Held until every check of the head has reported and passed, and every workflow GitHub started for it has finished. With no
      // branch protection GitHub merges at once on any merge call (gh's --auto included), and right after a push the head has no
      // check yet: an empty list is not green while the head holds a workflow that runs on pull requests, or a required check is
      // named; and another check that passed does not stand for a workflow whose run has not started. A workflow with no run 3
      // minutes after this adapter first saw the head is taken as left out by its path filter.
      // Every read this merge is decided by refuses it when a limit is spent (the error keeps its time to try again).
      const names = await requiredRead(p?.baseRefName, { fresh: true }).catch(e => { if (limited(e)) throw e; return lastRules(p?.baseRefName); });
      const rollup = p?.statusCheckRollup ?? [];
      const unreportedNames = names.filter(n => !rollup.some(c => (c.name ?? c.context) === n)), unreported = unreportedNames.length > 0;
      let waiting = rollup.some(c => classify(c) === 'pending');
      const expected = await prWorkflows(ours);
      if (firstSeen.size > 500) firstSeen.clear();
      const seenKey = `${repo}@${ours}`;
      if (!firstSeen.has(seenKey)) firstSeen.set(seenKey, Date.now());
      let missing = false, runRed = false, unread = false; // unread: the head's runs could not be listed
      if (expected.length) {
        const runs = await runsOf(ours, { fresh: true });
        if (runs) {
          for (const r of runs.values()) {
            if (String(r.status).toLowerCase() !== 'completed') waiting = true;
            else if (!PASSED_RUN.has(String(r.conclusion).toLowerCase()) && String(r.conclusion).toLowerCase() !== 'cancelled') runRed = true;
          }
          // The head's own first run is the clock when there is one: the engine restarts after each of its merges and a map held in memory
          // starts the 3 minutes again, so a path-filtered workflow would hold a merge for ever on a restart that came every few minutes.
          const started = Math.min(...[...runs.values()].map(r => Date.parse(r.created_at)).filter(Number.isFinite), firstSeen.get(seenKey));
          missing = expected.some(f => !runs.has(f)) && Date.now() - started < MISSING_RUN_MS;
        } else unread = true;
      }
      // While something still runs or has not reported, the pull request is refused with no look at the base branch.
      const early = waiting || missing || unreported || (unread && !rollup.length);
      if (unread && !rollup.length) missing = true;
      const gate = early ? null : summarizeChecks(await gated(rollup, p?.baseRefName, true, { fresh: true }));
      const state = early ? (rollup.length ? 'pending' : 'none') : gate.state;
      if (unread && state === 'none') missing = true;
      // A check the host does not require, finished red (not cancelled), holds the merge for good: the wait sends the build back to fix it (OSS-5099).
      const redNames = (gate?.failing ?? []).filter(n => names.length && !names.includes(n) && rollup.some(c => (c.name ?? c.context) === n && String(c.conclusion ?? c.state).toLowerCase() !== 'cancelled'));
      if (state === 'fail' && redNames.length)
        refuse(`the checks of ${ours} are fail`, { kind: 'transient', notGreen: true, failing: redNames, head: ours });
      if (waiting || missing || runRed || unreported || (state === 'none' ? names.length > 0 : state !== 'pass'))
        refuse(`the checks of ${ours} ${state === 'none' || missing || unreported ? `have not reported yet${unreported ? ` (required: ${unreportedNames.join(', ')})` : ''}` : waiting ? 'still run' : `are ${runRed && state === 'pass' ? 'failing' : state}`}`, { kind: 'transient', notGreen: true, head: ours });
      // Which sign-in merges (a workflow file goes with the login, and so does a list that cannot be read), read before the base
      // branch so that nothing slow stands between that read and the merge.
      const workflows = !!mergeToken && await filesOf(number, { ...p, state: 'OPEN' }).then(touchesWorkflows, () => true);
      // Read only once the pull request's own checks are green, so one that waits for them never reads the base branch. Held while the required check's newest run on the base branch failed: a merge would land on a red main. With no required
      // check named, a red test check on the base branch holds it the same way.
      if (p?.baseRefName && !repair) {
        if (!names.length) {
          const last = new Map();
          for (const r of await checkRunsAt(p.baseRefName, '', { fresh: true })) if (r?.name && /test/i.test(r.name) && !(last.get(r.name)?.id > r.id)) last.set(r.name, r);
          for (const [name, r] of last) if (String(r.status).toLowerCase() === 'completed' && !PASSED_RUN.has(String(r.conclusion).toLowerCase()) && String(r.conclusion).toLowerCase() !== 'cancelled')
            refuse(`${name} is red on ${p.baseRefName}`, { kind: 'transient', mainRed: true });
        } else {
          const now = await newestResult(p.baseRefName, names, { fresh: true });
          if (now && !PASSED_RUN.has(now.conclusion)) refuse(`${now.name ?? names.join(', ')} is red on ${p.baseRefName}`, { kind: 'transient', mainRed: true });
        }
      }
      // A squash commit is the title and number only: GitHub's default message adds the pull request text and every
      // commit message, which can carry a tracker id into a public history.
      const msg = method === 'squash' ? ['--subject', p.title ? `${p.title} (#${number})` : `Pull request #${number}`, '--body', ''] : [];
      try {
        return await put('pr.merge', `merge:${number}:${auto ? 'auto' : method}`, async () => {
        try { await ghMerge(['pr', 'merge', String(number), ...(auto ? ['--auto'] : []), `--${method}`, '--match-head-commit', ours, ...msg], { workflows }); }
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
        if (NOT_ALLOWED.test(String(e.message))) refuseMethod(method);
        if (BASE_MOVED.test(String(e.message))) e.head = ours; // the race of this head: its wait asks again later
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
    async armMerge(number, method, { repair = false, onRace } = {}) {
      // A conflict, or a race with another merge (the base moved): the merged wait looks again and retries.
      const conflict = m => /not mergeable|cannot be cleanly created/i.test(m) || BASE_MOVED.test(m);
      const later = e => { if (BASE_MOVED.test(String(e.message))) onRace?.(e.head); return MERGE_LATER; };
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
          if (conflict(msg)) return later(e);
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
            if (conflict(String(e2.message))) return later(e2);
            throw e2;
          }
        }
      }
      throw last;
    },
    // Merges now a pull request the host calls ready, with the same checks as merge(): each method the repository allows
    // in turn. Answers 'merged', or in words why it is not ready.
    async mergeIfReady(number, { repair = false } = {}) {
      const p = await prView(number, 'mergeStateStatus', { settle: true });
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
      // A pull request GitHub cannot resolve (a number that was never one, or one removed) has no merge to disarm.
      const gone = e => /Could not resolve to a PullRequest/i.test(String(e?.message ?? e));
      // One GitHub says is not armed needs no write: GitHub refuses it, and the refused call counts as a write all the same.
      try { const p = await prView(number, 'state,autoMergeRequest', { fresh: true }); if (p?.state && (p.state !== 'OPEN' || p.autoMergeRequest === null)) return; } catch (e) { if (gone(e)) return; /* read failed: try the disarm itself */ }
      try { await put('pr.merge', `disarm:${number}`, () => ghMerge(['pr', 'merge', String(number), '--disable-auto'])); } catch (e) { if (!gone(e)) throw e; }
    },
    // The group check of src/merge-group.mjs. groupOpen makes one branch with the base and each pull request as its own squash commit
    // (its title and number, its head commit's author), in the order given, and opens a draft pull request on it for the checks. A
    // pull request that is not the engine's own head, comes from a fork, changes no file or conflicts is left out (`left`).
    async groupOpen(list) {
      const git = (a, o) => run('git', a, { ...(cwd ? { cwd } : {}), ...o });
      const views = [];
      for (const n of list) views.push({ n, ...(await json('pr', 'view', String(n), '--json', 'title,headRefName,headRefOid,baseRefName,isCrossRepository,changedFiles,files')) });
      const ref = views[0].baseRefName;
      await git(['fetch', '--quiet', cfgRemote, `+refs/heads/${ref}:refs/remotes/${cfgRemote}/${ref}`]);
      const base = String(await git(['rev-parse', `refs/remotes/${cfgRemote}/${ref}`])).trim();
      const left = [], included = [], heads = {};
      let tip = base, workflows = false;
      for (const v of views) {
        const ours = String(await git(['rev-parse', '--verify', `refs/heads/${v.headRefName}`]).catch(() => '')).trim();
        const mine = ours && (ours === v.headRefOid || await updatedFrom(ours, v.headRefOid, ref) || await rebasedFrom(ours, v.headRefOid, ref));
        if (!mine || v.isCrossRepository || !v.changedFiles || v.baseRefName !== ref) { left.push(v.n); continue; }
        try {
          await git(['fetch', '--quiet', cfgRemote, v.headRefOid]);
          const from = String(await git(['merge-base', base, v.headRefOid])).trim();
          const tree = String(await git(['merge-tree', '--write-tree', `--merge-base=${from}`, tip, v.headRefOid])).trim().split('\n')[0];
          if (!tree || tree === String(await git(['rev-parse', `${tip}^{tree}`])).trim()) throw new Error('no change');
          const [name, email, date] = String(await git(['log', '-1', '--format=%an%n%ae%n%aI', v.headRefOid])).trim().split('\n');
          tip = String(await git(['commit-tree', tree, '-p', tip, '-m', v.title ? `${v.title} (#${v.n})` : `Pull request #${v.n}`], { env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date } })).trim();
          included.push(v.n); heads[v.n] = v.headRefOid;
          workflows ||= touchesWorkflows(v.files);
        } catch { left.push(v.n); } // a conflict with the group, or nothing left to change
      }
      if (!included.length) return { pr: null, included, left };
      const branch = `of-group/${tip.slice(0, 12)}`;
      await put('git.push', `group:${branch}`, () => git(['push', '--quiet', cfgRemote, `${tip}:refs/heads/${branch}`]));
      const url = String(await put('pr.new', `group:${branch}`, () => gh('pr', 'create', '--draft', '--head', branch, '--base', ref, '--title', `Group check of ${included.map(n => `#${n}`).join(' ')}`, '--body', 'One check of the base branch with these pull requests together. It closes when the group lands or splits.\n\nKind: fix'))).trim();
      return { pr: Number(/(\d+)\s*$/.exec(url)?.[1]), head: tip, base, ref, branch, included, heads, left, workflows };
    },
    // The group's check: state 'pass', 'fail', 'pending' or 'none' (nothing reported yet); a cancelled check is listed apart from the failing ones.
    async groupState(number) {
      const p = await json('pr', 'view', String(number), '--json', 'statusCheckRollup,baseRefName');
      const rollup = await gated(p?.statusCheckRollup, p?.baseRefName);
      const cancel = c => c.conclusion === 'CANCELLED';
      const { state, failing, pending } = summarizeChecks(rollup);
      const cancelled = (rollup ?? []).filter(c => cancel(c) && c.detailsUrl).map(c => runUrlOf(c.detailsUrl));
      const failed = failing.filter(name => !(rollup ?? []).some(c => (c.name ?? c.context) === name && cancel(c)));
      return { state: pending.length ? 'pending' : failed.length ? 'fail' : cancelled.length ? 'cancelled' : state, failing: failed, pending, cancelled: [...new Set(cancelled)] };
    },
    // Moves the base to the checked head (a move forward only, so main holds exactly the files the group check read) and closes each
    // pull request of the group with the commit that holds it. Returns that commit.
    async groupLand(g) {
      await put('api.patch', `group-land:${g.head}`, () => ghMerge(['api', '-X', 'PATCH', `${api}/git/refs/heads/${g.ref}`, '-f', `sha=${g.head}`, '-F', 'force=false'], { workflows: g.workflows }));
      for (const n of g.included) await put('pr.close', `group-close:${n}:${g.head}`, () => gh('pr', 'close', String(n), '--comment', `Merged into ${g.ref} as its own commit in the group checked in pull request ${g.pr} (${g.head}).`)).catch(() => {});
      await this.groupClose(g);
      return g.head;
    },
    async groupClose(g) {
      if (g?.pr) await put('pr.close', `group-end:${g.pr}`, () => gh('pr', 'close', String(g.pr), '--delete-branch')).catch(() => {});
    },
    // Where only rebase merges are allowed, a merge commit would make the branch one GitHub cannot merge: the update rebases.
    // Over REST: `gh pr update-branch` is a GraphQL write, and fails when only that budget is spent. The merge token goes first.
    async updateBranch(number) {
      const workflows = mergeToken ? touchesWorkflows(await this.files(number).catch(() => [])) : false;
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
      const c = await compare(from, to);
      if (c?.status !== 'ahead') return [to];
      const stray = [];
      // The merged pull requests read once, newest first: a merge commit is named in its pull request the moment it merges, while
      // the commit's own pull request list, and a message that names the number (a rebase merge keeps the commit's own message), may not say so.
      let closed;
      const mergedAs = async sha => (closed ??= (await json('api', `${api}/pulls?state=closed&sort=updated&direction=desc&per_page=50`).catch(() => null)) ?? []).some(p => p?.merged_at && p.merge_commit_sha === sha);
      const held = async ({ sha, commit }) => {
        if (directPaths?.length && !own.includes(sha)) {
          const files = (await commitOf(sha).catch(() => null))?.files;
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
      // push of the step. The commits the worktree made itself are the ones its reflog records as a commit, a pick or a merge.
      try {
        const above = String(await run('git', ['rev-list', '--first-parent', `${from}..HEAD`], { cwd: dir })).split('\n').filter(Boolean);
        const made = new Set(String(await run('git', ['reflog', '--format=%H %gs', 'HEAD'], { cwd: dir })).split('\n')
          .filter(l => /^\w+ (commit|rebase \(pick\)|cherry-pick|merge )/.test(l)).map(l => l.split(' ')[0]));
        return above.filter(sha => made.has(sha));
      } catch { return []; }
    },
    async recentMerges(paths, { days = 14, now = Date.now() } = {}) {
      if (!paths?.length) return [];
      const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
      // One list costs four requests and every build that starts asks for it: the same one serves for five minutes.
      if (merges?.since !== since || now - merges.at >= MERGES_MS) {
        const at = merges = { since, at: now, list: json('pr', 'list', '--state', 'merged', '--search', `merged:>=${since}`, '--json', 'number,title,files', '--limit', '100') };
        at.list.catch(() => { if (merges === at) merges = null; });
      }
      const prs = await merges.list;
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
// A run of a fork's branch belongs to no ticket: its branch name and title are whatever its author wrote.
const ofFork = r => !!(r.head_repository?.full_name && r.repository?.full_name && r.head_repository.full_name.toLowerCase() !== r.repository.full_name.toLowerCase());
export const runEvent = (repo, r, ticketFor) => stored(r.updated_at, { key: `github:${repo}:run:${r.id}:${r.run_attempt ?? 1}`, type: 'check.finished', ticket: ofFork(r) ? null : ticketFor(r.head_branch, r.display_title, { repo, numbers: (r.pull_requests ?? []).map(p => p.number) }),
  payload: { repo, name: r.name, path: r.path, run: r.id, attempt: r.run_attempt ?? 1, conclusion: r.conclusion, sha: r.head_sha, branch: r.head_branch, prs: (r.pull_requests ?? []).map(p => p.number), url: r.html_url } });
export const releaseEvent = (repo, r) => stored(r.published_at, { key: `github:${repo}:release:${r.id}`, type: 'release.published', ticket: null,
  payload: { repo, tag: r.tag_name, url: r.html_url } });

// The messages the engine asks GitHub for (src/webhooks.mjs). A check run is asked for other apps' checks: an Actions job shows in its run.
// A workflow job is asked for the runner watch only (src/runner-fallback.mjs): it says which label a job waits on and when it starts.
export const HOOK_EVENTS = ['check_run', 'pull_request', 'push', 'release', 'status', 'workflow_job', 'workflow_run'];
const PR_MOVES = new Set(['auto_merge_disabled', 'auto_merge_enabled', 'closed', 'converted_to_draft', 'edited', 'opened', 'ready_for_review', 'reopened', 'synchronize']);
// What a message says of the merge waits of its repository (src/hook-health.mjs): look: something a wait reacts to changed; prs: the
// pull requests it names (none: any may be meant); main: it is about the default branch; others: a check that is no Actions run. ci: a CI job or run that
// may wait for a runner (done: it waits no more), for the runner watch.
export function hookTold(kind, body) {
  const repo = body?.repository?.full_name, base = body?.repository?.default_branch;
  if (!repo) return null;
  const say = more => ({ repo, look: true, prs: [], main: false, others: false, ...more }), nums = xs => (xs ?? []).map(p => p.number).filter(Number.isInteger);
  const quiet = { repo, look: false, prs: [], main: false, others: false };
  if (kind === 'pull_request') return PR_MOVES.has(body.action) ? say({ prs: [body.pull_request?.number ?? body.number].filter(Number.isInteger) }) : quiet;
  if (kind === 'push') return base && body.ref === `refs/heads/${base}` ? say({ main: true }) : quiet; // a pull request's own push comes as synchronize
  if (kind === 'workflow_run') {
    const run = body.workflow_run, ci = run?.id && { key: `run:${run.id}`, done: body.action === 'completed' };
    if (body.action === 'in_progress') return { ...quiet, ci };
    return ['completed', 'requested'].includes(body.action) ? say({ prs: nums(run?.pull_requests), main: !!base && run?.head_branch === base, ci }) : quiet;
  }
  if (kind === 'workflow_job') {
    const job = body.workflow_job;
    return job?.id && ['queued', 'in_progress', 'completed'].includes(body.action) ? { ...quiet, ci: { key: `job:${job.id}`, done: body.action !== 'queued', at: Date.parse(job.created_at) || undefined, labels: job.labels ?? [] } } : quiet;
  }
  if (kind === 'check_run') return body.action === 'completed' && body.check_run?.app?.slug !== 'github-actions' ? say({ prs: nums(body.check_run?.pull_requests), others: true }) : quiet;
  if (kind === 'status') return say({ others: true });
  return quiet;
}

export function githubHook({ prefix = 'of/', ticketFor = ticketOf(prefix) } = {}) {
  return {
    name: 'github', signature: h => h['x-hub-signature-256'],
    told: (body, { headers }) => hookTold(headers['x-github-event'], body),
    // names: the repositories of the settings (null: any). A message of another one is no event, and one spelled in other letters takes
    // the settings' spelling, so its event has the key the poll gives it. keeps: whether a finished run that is no ticket's and not of
    // the default branch is stored (a proof waits for it); every other one only tells of the merge waits (told).
    event(body, { headers, names = null, keeps = null }) {
      const kind = headers['x-github-event'], said = body?.repository?.full_name;
      const repo = names ? names().find(n => n.toLowerCase() === String(said).toLowerCase()) : said;
      if (!repo) return null;
      if (kind === 'pull_request' && body.action === 'closed' && body.pull_request?.merged) return prEvent(repo, body.pull_request, ticketFor);
      if (kind === 'workflow_run' && body.action === 'completed') {
        const r = body.workflow_run, ev = runEvent(repo, { repository: body.repository, ...r }, ticketFor);
        return !keeps || ev.ticket || (!ofFork({ repository: body.repository, ...r }) && r.head_branch === body.repository.default_branch) || r.name === 'culprit' || keeps(repo) ? ev : null;
      }
      if (kind === 'release' && body.action === 'published') return releaseEvent(repo, body.release ?? {});
      return null;
    },
  };
}
