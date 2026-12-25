// The one place a `gh` command of the engine is made. It picks the sign-in, asks a REST read again with that sign-in's ETag (a "not
// modified" answer costs nothing), joins two same reads made at once, waits on a spent limit, and counts every call. A write comes
// here after its limiter turn (write() of src/github-write.mjs, checked on the caller's side) and is never made twice by itself.
// A job process reaches the engine's kernel over a socket (src/github-kernel-socket.mjs).
import { createHash } from 'node:crypto';
import { run as outboundRun } from '../adapters/outbound.mjs';
import { writeKind } from './github-write.mjs';
import { answerStore, isFixed, plainFault, readAnswer } from './kept-reads.mjs';
import { classify, isRateFault } from './error-kind.mjs';
import { RateLimited, budgetOf } from '../adapters/github.mjs';
export { RateLimited };

const FIELD = /^(-X|--method|-f|-F|--field|--raw-field|--input)/;
const WHOLE = /^(-i|--include|--paginate|--slurp|-q|--jq|-t|--template)(=|$)/;
// The answers that mean "not with this token": it lacks the permission or does not see the repository.
const NOT_THIS_TOKEN = /HTTP 40[134]|not accessible by integration|bad credentials|refusing to allow a github app|without `?workflows?`? permission|could not resolve to a repository/i;
// GitHub's two limits. The hourly budget is spent when no call is left or the words say so. A secondary limit (too much at once) asks
// for a short pause and leaves the budget as it is.
const BUDGET_WORDS = /API rate limit (already )?exceeded/i;
const SECONDARY = /secondary rate limit|abuse detection/i;
const REFUSED_TOKEN = /HTTP 401|bad credentials/i;
const PAUSE_MS = 60_000, PAUSE_MAX_MS = 15 * 60_000;
const POOL_ALARM = 'engine:config:github-pool';
// The commands that can be asked for here: none of them prints a token. Flags that print the request's headers or send the token to
// another host are refused.
const COMMANDS = new Set(['api', 'pr', 'run', 'workflow', 'release', 'issue', 'repo', 'label', 'search', 'ruleset', 'cache']);
const NEVER = /^(--verbose|--hostname|--show-token)(=|$)/;
const DAY = 86_400_000, HOUR = 3_600_000, NO_ACCESS_MS = HOUR, FLUSH_MS = 30_000, KEPT_HOURS = 48, TELL_MS = 5 * 60_000;
export const CALLS_KEY = 'github:calls:';

const defaultRun = (cmd, args, opts) => outboundRun({ call: 'gh', target: args.join(' ').match(/(?:repos\/|--repo )([\w.-]+\/[\w.-]+)/)?.[1] ?? 'local' }, cmd, args, opts);
const pathOf = args => (args[0] === 'api' ? args.slice(1).find((a, i, all) => !a.startsWith('-') && !['-H', '--header', '-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', '-q', '--jq', '-t', '--template'].includes(all[i - 1])) ?? '' : '');
const hide = (value, token) => (token && typeof value === 'string' ? value.split(token).join('***') : value);
const hideError = (e, token) => { if (e && typeof e === 'object') for (const k of ['message', 'out', 'err', 'stack']) if (typeof e[k] === 'string') e[k] = hide(e[k], token); return e; };
// The message of a failed `gh api -i`, with no header in it: header names (Retry-After, X-RateLimit-…) read as a spent limit.
const explain = (cmd, code, out, err) => {
  const body = /^HTTP\/\S+ \d{3}/.test(out) ? readAnswer(out).body : out;
  return `${cmd} exited ${code}: ${err.trim().slice(-500)}${body.trim() ? `\n${body.trim().slice(-2000)}` : ''}`;
};
// What the answer's headers say of the budget it was counted on.
function limitsOf(text) {
  if (!/^HTTP\/\S+ \d{3}/.test(String(text ?? ''))) return null;
  const head = String(text).split(/\r?\n\r?\n/)[0], h = n => new RegExp(`^${n}:\\s*(\\S+)`, 'im').exec(head)?.[1];
  const remaining = h('x-ratelimit-remaining'), reset = Number(h('x-ratelimit-reset')) * 1000, after = Number(h('retry-after'));
  return { remaining: remaining == null ? null : Number(remaining), reset: reset || 0, resource: h('x-ratelimit-resource') ?? null, after: after > 0 ? after * 1000 : 0 };
}
function actionOf(args, kind) {
  if (kind) return `write:${kind}`;
  const [top, sub] = args, path = pathOf(args);
  if (path === 'graphql') return 'graphql';
  if (top === 'run') return args.some(a => /^--log/.test(a)) ? 'logs' : 'runs';
  if (top !== 'api') return top === 'pr' ? 'pr' : `${top}.${sub ?? ''}`;
  return /\/logs(\?|$)/.test(path) ? 'logs' : /\/check-runs/.test(path) ? 'checks' : /\/status(es)?([/?]|$)/.test(path) ? 'status' : /\/actions\//.test(path) ? 'runs'
    : /\/pulls([/?]|$)/.test(path) ? 'pr' : /\/(commits|compare|rules|branches|git)([/?]|$)/.test(path) ? 'main' : 'api';
}

// lend, lendMerge: the lenders of adapters/github.mjs (one for the process). keepDir: the folder of the kept answers (none: memory).
// db: where the counts are kept, when there is one.
export function createKernel({ run = defaultRun, lend, lendMerge, keepDir, db, now = Date.now, log = m => console.log(m), floor = 100, callMs = 120_000, grace } = {}) {
  const store = answerStore(keepDir, { now });
  const flights = new Map(); // one read in hand for each question
  const budgets = new Map(); // `<sign-in>:<budget>` -> { remaining, reset }, from the answers' headers
  const noAccess = new Map(); // a repository (or one of its paths) the lent sign-in may not read -> until
  const reached = new Set(); // repositories a lent sign-in has read
  const readBy = new Set(); // `<lent sign-in> <repository>` it has read
  const gone = new Map(); // `<repository> <path>` the login too answered 404 -> until
  const paused = new Map(); // sign-in held by a secondary limit -> { until, times }
  const told = new Map(); // lent sign-in -> { at, calls } of the last report to the pool
  const dry = new Map(); // budget -> { until, reset }: the pool had no token with room

  let broken = true; // the last ask of the pool failed; also at the start, so an alarm left by the last engine is cleared

  // ----- counts -----
  let pending = {}, timer = null, hour = null;
  const hourOf = t => new Date(t).toISOString().slice(0, 13);
  const add = (into, from) => { for (const [k, v] of Object.entries(from)) { const a = (into[k] ??= { calls: 0, notModified: 0 }); a.calls += v.calls; a.notModified += v.notModified; } return into; };
  const sum = by => { let total = 0, notModified = 0; for (const v of Object.values(by)) { total += v.calls; notModified += v.notModified; } return { total, notModified, counted: total - notModified }; };
  const stored = h => { try { return JSON.parse(db?.kv?.(CALLS_KEY + h) ?? '{}'); } catch { return {}; } };
  const memory = {}; // with no database: this process's counts
  function flush() {
    clearTimeout(timer); timer = null;
    const out = pending; pending = {};
    for (const [h, by] of Object.entries(out)) {
      try {
        if (!db?.kv) { add((memory[h] ??= {}), by); continue; }
        db.kv(CALLS_KEY + h, JSON.stringify(add(stored(h), by)));
        for (const k of db.kvKeys?.(CALLS_KEY)?.slice(0, -KEPT_HOURS) ?? []) db.kvDelete(k);
      } catch { /* a count that cannot be written never stops a call */ }
    }
  }
  const countsOf = h => add(add({}, db?.kv ? stored(h) : memory[h] ?? {}), pending[h] ?? {});
  function count(action, signIn, free) {
    const h = hourOf(now());
    if (hour && hour !== h) {
      flush();
      const s = sum(countsOf(hour));
      try { log(`github calls ${hour}:00 UTC: ${s.total} made, ${s.counted} counted, ${s.notModified} not modified`); } catch {}
    }
    hour = h;
    add((pending[h] ??= {}), { [`${action}|${signIn}`]: { calls: 1, notModified: free ? 1 : 0 } });
    if (!timer) { timer = setTimeout(flush, FLUSH_MS); timer.unref?.(); }
  }

  // ----- budgets -----
  const signOf = lent => (lent ? createHash('sha256').update(lent.token).digest('hex').slice(0, 16) : 'login');
  const budget = (sign, res) => { const b = budgets.get(`${sign}:${res}`); return b && b.reset > now() ? b : null; };
  const low = (sign, res) => { const b = budget(sign, res); return b && b.remaining <= floor ? b : null; };
  const held = sign => { const p = paused.get(sign); return p && p.until > now() ? p.until : 0; };
  // Retry-After when GitHub gives one; else a minute, twice as long after each repeat with no good answer between.
  const pause = (sign, after) => {
    const times = (paused.get(sign)?.times ?? 0) + 1, until = now() + (after || Math.min(PAUSE_MS * 2 ** (times - 1), PAUSE_MAX_MS));
    paused.set(sign, { until, times });
    if (paused.size > 100) paused.delete(paused.keys().next().value);
    return until;
  };
  const spend = (sign, res, lim) => {
    // The reset the headers name holds only when they say none is left; else the one seen before, else a minute.
    const reset = lim?.after ? now() + lim.after : lim?.remaining === 0 && lim.reset > now() ? lim.reset : budget(sign, res)?.reset ?? now() + 60_000;
    budgets.set(`${sign}:${res}`, { remaining: 0, reset });
    return reset;
  };
  function note(sign, res, lim, free) {
    if (lim?.remaining != null && lim.reset) budgets.set(`${sign}:${lim.resource ?? res}`, { remaining: lim.remaining, reset: lim.reset });
    else if (!free) { const b = budget(sign, res); if (b) b.remaining--; }
    if (budgets.size > 500) budgets.delete(budgets.keys().next().value);
  }
  function report(lent, sign) {
    const b = budget(sign, 'core');
    if (!b || !lent.tell) return;
    const last = told.get(sign) ?? { at: 0, calls: 0 };
    if (now() - last.at < TELL_MS && ++last.calls < 50) return void told.set(sign, last);
    told.set(sign, { at: now(), calls: 0 });
    if (told.size > 100) told.delete(told.keys().next().value);
    lent.tell(b.remaining, b.reset);
  }

  // ----- one call -----
  // lent: the pool's token, or null for the login. The answer is { text, status, etag, changed }.
  async function once(args, o, lent, { action, kind, key }) {
    const top = args[0], path = pathOf(args), res = budgetOf(args);
    const all = [...args, ...(o.repo && top !== 'api' && !args.includes('--repo') && !args.includes('-R') ? ['--repo', o.repo] : [])];
    const rest = all.slice(1), whole = rest.some(a => WHOLE.test(a));
    const get = !kind && top === 'api' && path !== 'graphql' && path !== 'rate_limit' && !whole && !rest.some(a => FIELD.test(a));
    const keep = get && !path.includes('{');
    const fixed = keep && isFixed(path);
    const sign = signOf(lent), who = fixed ? 'fixed' : sign, signIn = lent ? (o.merge ? 'merge' : 'lent') : 'login';
    const entry = keep ? store.get(key) : null, was = entry?.by[who] ?? null;
    const last = entry && Object.values(entry.by).sort((a, b) => b.at - a.at)[0];
    let cmd = all;
    if (get) cmd = ['api', '-i', ...rest, ...(was?.etag ? ['-H', `If-None-Match: ${was.etag}`] : [])];
    else if (top === 'api' && path === 'graphql' && !whole) cmd = [...all, '-i'];
    const added = cmd !== all;
    // A read with the login says GH_POOL=off: a `gh` wrapper that lends its own token would answer as an app, and its ETag, budget and
    // count would be filed under the login. A write is left as it is (the wrapper refuses one with the pool off).
    const opts = { timeout: o.timeout ?? callMs, ...(grace != null && { grace }), ...(o.cwd && { cwd: o.cwd }), ...(o.input != null && { input: o.input }), ...(added && { explain }), ...(!lent && !kind && { env: { GH_POOL: 'off' } }) };
    let text;
    try { text = String((await (lent ? lent.run : run)('gh', cmd, opts)) ?? ''); }
    catch (e) {
      const lim = limitsOf(e?.out);
      if (added) plainFault(e);
      hideError(e, lent?.token);
      const free = !!was && e?.status === 304;
      note(sign, res, lim, free);
      count(action, signIn, free);
      if (free) { if (!held(sign)) paused.delete(sign); store.used(key); return { text: was.body, status: 304, etag: was.etag, changed: last?.body !== was.body }; }
      if (e && typeof e === 'object') {
        e.signIn = lent ? 'lent' : 'login';
        // A refusal that says no call is left is a spent limit, whatever its words. One with calls left that names a secondary
        // limit, or says when to try again, only pauses this sign-in.
        const words = `${e.message ?? ''}\n${e.err ?? ''}\n${e.out ?? ''}`, told = (lim?.after || lim?.remaining === 0) && (e.status === 403 || e.status === 429);
        if (isRateFault(e) || told || SECONDARY.test(words)) {
          const short = lim?.remaining !== 0 && !BUDGET_WORDS.test(words) && (SECONDARY.test(words) || !!lim?.after || e.status === 429);
          e.spentUntil = short ? pause(sign, lim?.after) : spend(sign, lim?.resource ?? res, lim);
          e.paused = short;
          e.rateLimit = true;
        }
      }
      throw e;
    }
    const answer = added && /^HTTP\/\S+ \d{3}/.test(text) ? readAnswer(text) : null;
    const free = !!was && answer?.status === 304;
    note(sign, res, answer && limitsOf(text), free);
    count(action, signIn, free);
    if (!held(sign)) paused.delete(sign);
    if (lent) report(lent, sign);
    if (free) { store.used(key); return { text: was.body, status: 304, etag: was.etag, changed: last?.body !== was.body }; }
    const body = hide(answer ? answer.body : text, lent?.token), etag = answer?.etag ?? null;
    if (keep && (etag || fixed)) store.put(key, who, etag, body);
    return { text: body, status: answer?.status ?? 200, etag, changed: last ? last.body !== body : true };
  }

  const loginCall = async (args, o, how, { lentTried = false, hold = true } = {}) => {
    const res = budgetOf(args), b = hold && low('login', res), wait = hold && held('login');
    if (b || wait) throw new RateLimited(Math.max(b?.reset ?? 0, wait, now() + 1000));
    try { return await once(args, o, null, how); }
    catch (e) {
      if (e && typeof e === 'object') {
        if (lentTried) e.lentTried = true;
        if (e.rateLimit) Object.assign(e, { github: true, retryAt: e.retryAt ?? e.spentUntil });
        delete e.rateLimit; delete e.spentUntil; delete e.paused;
        if (!e.kind) e.kind = classify(e);
      }
      throw e;
    }
  };
  // The pool's token; null when it has none with room. A pool command that fails is no spent limit: it is thrown as its own
  // transient fault, with one alarm that names it until the pool lends again.
  async function borrow(lender) {
    if (!lender) return null;
    try {
      const lent = await lender();
      if (lent?.token && broken) { broken = false; try { db?.clearAlarm?.(POOL_ALARM); } catch {} }
      return lent;
    } catch (e) {
      const fault = e && typeof e === 'object' ? e : new Error(String(e));
      Object.assign(fault, { github: true, kind: fault.kind ?? 'transient', retryAt: fault.retryAt ?? now() + PAUSE_MS });
      broken = true;
      try { db?.alarm?.({ key: POOL_ALARM, text: `the GitHub token pool failed, so reads wait: ${fault.message}` }); } catch {}
      throw fault;
    }
  }

  // A read: the pool's token while there is one with room. A spent limit waits; it never goes to the login.
  async function read(args, o, how) {
    const path = pathOf(args);
    if (how.key && isFixed(path)) {
      const got = store.get(how.key)?.by.fixed;
      if (got) { store.used(how.key); return { text: got.body, status: 304, etag: got.etag, changed: false }; }
    }
    const loginOnly = o.own || !lend || path === 'rate_limit' || path === 'user';
    if (loginOnly) return loginCall(args, o, how);
    const repo = o.repo ?? /^repos\/([^/]+\/[^/]+)/.exec(path)?.[1] ?? o.cwd ?? '';
    const res = budgetOf(args), here = `${repo} ${path || args.slice(0, 2).join(' ')}`;
    if ((noAccess.get(repo) ?? 0) > now() || (noAccess.get(here) ?? 0) > now()) return loginCall(args, o, how, { lentTried: true });
    const empty = dry.get(res);
    if (empty && empty.until > now()) throw new RateLimited(empty.reset);
    const seen = new Set();
    let soonest = 0, dropped = false;
    const wait = () => {
      const reset = Math.max(soonest || now() + 60_000, now() + 1000);
      dry.set(res, { until: Math.min(reset, now() + 30_000), reset });
      return new RateLimited(reset);
    };
    for (let tries = 0; tries < 8; tries++) {
      const lent = await borrow(lend);
      if (!lent?.token) { const until = lent?.until ?? lend.until; if (until > now()) soonest = soonest ? Math.min(soonest, until) : until; break; }
      const sign = signOf(lent), spent = low(sign, res);
      if (held(sign)) throw new RateLimited(held(sign)); // a short pause is waited out: it takes no other app and no login
      if (spent) {
        soonest = soonest ? Math.min(soonest, spent.reset) : spent.reset;
        if (seen.has(sign)) break;
        seen.add(sign);
        await lent.spent?.(spent.reset); // told before it is asked again, so it can lend another
        continue;
      }
      try {
        const got = await once(args, o, lent, how);
        reached.add(repo);
        readBy.add(`${sign} ${repo}`);
        if (readBy.size > 500) readBy.delete(readBy.keys().next().value);
        gone.delete(here);
        return got;
      } catch (e) {
        if (e?.paused) throw new RateLimited(e.spentUntil);
        if (e?.rateLimit) { // the pool is told, and asked for another
          soonest = soonest ? Math.min(soonest, e.spentUntil) : e.spentUntil;
          await lent.spent?.(e.spentUntil);
          continue;
        }
        const text = String(e?.message ?? e), badToken = e?.status === 401 || REFUSED_TOKEN.test(text);
        // A token GitHub no longer takes is dropped and a fresh one asked; the login only when that one is refused too.
        if (badToken && lent.dead) {
          lent.dead(lent.token);
          if (!dropped) { dropped = true; continue; }
        }
        // Not there, for a sign-in that reads this repository (or when the login said so this hour): that is the answer. Branch
        // protection is always confirmed by the login first: it decides what a merge needs, and an app may get 404 for no right.
        const missing = e?.status === 404 || /HTTP 404/.test(text), sure = readBy.has(`${sign} ${repo}`) && !/\/protection(\/|\?|$)/.test(path);
        if (!NOT_THIS_TOKEN.test(text) || (missing && (sure || (gone.get(here) ?? 0) > now()))) { if (e && typeof e === 'object' && !e.kind) e.kind = classify(e); throw e; }
        let got;
        try { got = await loginCall(args, o, how, { lentTried: true }); }
        catch (second) {
          if (missing && second?.status === 404) { gone.set(here, now() + NO_ACCESS_MS); if (gone.size > 500) gone.delete(gone.keys().next().value); }
          throw second;
        }
        // The login could read it: the app has no access. A repository it has read before is closed to it at this path only.
        if (e.status !== 401 && !/bad credentials/i.test(e.message)) {
          if (!reached.has(repo) && !/not accessible by integration/i.test(e.message)) noAccess.set(repo, now() + NO_ACCESS_MS);
          else noAccess.set(here, now() + NO_ACCESS_MS);
          if (noAccess.size > 500) noAccess.delete(noAccess.keys().next().value);
        }
        return got;
      }
    }
    throw wait();
  }

  // A merge, an armed or disarmed auto-merge and a branch update go with the merge token. No token, a token refused for access, a
  // spent one, or a change of a workflow file (the app may not) goes on with the login. A refusal of the merge itself is the answer.
  async function merging(args, o, how) {
    for (let tries = 0; tries < 2 && !o.workflows; tries++) {
      const lent = await borrow(lendMerge).catch(() => null); // a pool that failed has its alarm; the login merges
      if (!lent?.token || held(signOf(lent))) break;
      if (low(signOf(lent), budgetOf(args))) { lent.low?.(); break; }
      try { return await once(args, o, lent, how); }
      catch (e) {
        if (e?.rateLimit) { if (!e.paused) lent.spent?.(e.spentUntil); break; }
        const text = String(e?.message ?? e);
        if (!NOT_THIS_TOKEN.test(text)) { if (e && typeof e === 'object' && !e.kind) e.kind = classify(e); throw e; }
        // A token GitHub no longer takes is dropped and a fresh one asked, once.
        if (lent.dead && (e?.status === 401 || REFUSED_TOKEN.test(text))) { lent.dead(lent.token); if (!tries) continue; }
        try { o.onNote?.('merge-no-access'); } catch {}
        break;
      }
    }
    return loginCall(args, o, how);
  }

  async function call(args, o) {
    if (!Array.isArray(args) || !args.every(a => typeof a === 'string') || !COMMANDS.has(args[0]) || args.some(a => NEVER.test(a) || (args[0] === 'api' && /^[a-z]+:\/\//i.test(a))))
      throw Object.assign(new Error(`gh ${String(args?.[0] ?? '')} is not a command the engine runs`), { kind: 'fatal' });
    const kind = writeKind('gh', args);
    const key = !kind && args[0] === 'api' ? JSON.stringify([args, pathOf(args).includes('{') ? o.cwd ?? '' : '']) : null;
    const how = { action: o.action ?? actionOf(args, kind), kind, key };
    if (o.merge) { try { return await merging(args, o, how); } finally { flights.clear(); } }
    if (kind) { flights.clear(); try { return await loginCall(args, o, how); } finally { flights.clear(); } } // a read asked after a write is a new one
    const flight = JSON.stringify([args, o.repo ?? '', o.cwd ?? '', !!o.own, o.input ?? '']);
    if (!o.fresh && flights.has(flight)) return flights.get(flight);
    const p = read(args, o, how).finally(() => { if (flights.get(flight) === p) flights.delete(flight); });
    flights.set(flight, p);
    return p;
  }

  return {
    // The same argument lists as `gh`, without --repo (opts.repo adds it). opts.merge: the merge token; opts.workflows: the change
    // holds a workflow file; opts.own: the answer depends on who asks, so the login; opts.fresh: join no read already in hand.
    async gh(args, opts = {}) { return (await call(args, opts)).text; },
    // A REST read: { status, body, etag, changed }. body is the parsed JSON, or the text with raw. status 304: GitHub said the kept
    // answer still holds, or it is a fact that cannot change. changed: whether the body differs from the last one read.
    async get(path, { raw = false, ...opts } = {}) {
      const got = await call(['api', path], opts);
      return { status: got.status, body: raw ? got.text : JSON.parse(got.text || 'null'), etag: got.etag, changed: got.changed };
    },
    // The calls of this hour: { hour, total, counted, notModified, by: { '<action>|<sign-in>': { calls, notModified } } }.
    counts() { const h = hourOf(now()), by = countsOf(h); return { hour: h, ...sum(by), by }; },
    close() { flush(); },
  };
}
