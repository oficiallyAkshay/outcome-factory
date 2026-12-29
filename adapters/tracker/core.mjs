// The shared tracker core: what every outside tracker adapter does the same way, written once. An adapter keeps only
// what is its tracker's own (sign-in, status defaults, poll timings, API calls, toTicket) and calls these parts.
// How to write an adapter: README.md next to this file. The contract every adapter passes: tests/tracker-contract.test.mjs.
import { createHash } from 'node:crypto';
import { intentOf as intentOfStage, OWED_INTENT, STAGE_OF_INTENT, WRITE_STAGES } from '../../src/stage.mjs';
import { PUSH_TRIES } from '../../src/policy.mjs';
import { signOf } from '../../src/sign.mjs';
import { exec } from '../exec.mjs';
import { writeStatus, stopNote, PARKED, STOP_WHY, STOP_CAUSES } from '../../src/status-write.mjs';
import { http } from '../outbound.mjs';
import { asksLook, smallFix } from '../../src/roles.mjs';
import { auditTitle, designAudit } from '../../src/audit-shape.mjs';
import { knownRepo } from '../../src/repo-key.mjs';
import { clock } from '../../src/time.mjs';

export const ADAPTER_STAGES = ['alpha', 'stable'];
export const MAX_ADAPTER_LINES = 250; // an adapter longer than this has tracker-neutral code that belongs here

// A stable id (UUID v4 shape) from a write's key, so a retried write is the same comment, issue or link.
export const stableId = key => { const h = createHash('sha256').update(key).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) & 3]}${h.slice(17, 20)}-${h.slice(20, 32)}`; };

// Statuses: the adapter's defaults with the config's overrides layered over them. `in` maps a tracker status to an intent
// (open, held, closed, cancelled) or a stage that stands for one: the config's own mapping (by name, then by category), then
// the adapter's (by name, then by the tracker's built-in category). A name matches whatever its case, spaces and dashes, so
// "Todo" and "To Do" are one status. A status nothing maps is held and named by `unmapped`, so the engine asks about it once.
// `out` maps an engine stage to a tracker status name; null writes nothing.
export const statusKey = name => String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
// A write by a name the team lacks fits each state of the same Linear type whose name holds no ticket (never Triage, blocked,
// review, waiting, hold: a ticket filed there would sit for ever). One fit is taken; two or more are an ask: nothing is written.
const TYPE_OF = { todo: 'unstarted', inprogress: 'started', done: 'completed', canceled: 'canceled', cancelled: 'canceled', backlog: 'backlog' };
export const alike = (status, s) => s.type === TYPE_OF[statusKey(status)] && !/triage|block|review|wait|hold|pause/i.test(s.name);
// `set(overrides)` swaps the overrides in place (PUT /api/statuses): every reader of the map sees them at once, with no restart.
export function statusMap(defaults, overrides = {}) {
  // Backlog is parked, not stopped: nobody started the ticket, so no config may map it to a stop (a stopped ticket reads as
  // failed or cancelled and can be refiled). A mapping to an open or ready intent stays; a stop or cancel becomes held.
  const layer = m => new Map(Object.entries(m ?? {}).map(([k, v]) => [statusKey(k), /^backlog$/i.test(k) && ['stopped', 'cancelled'].includes(v) ? 'held' : v]));
  const lookIn = layers => s => { for (const m of layers) { const v = m.get(statusKey(s?.name)) ?? m.get(statusKey(s?.type)); if (v !== undefined) return v; } };
  const map = { defaults, lookDefault: lookIn([layer(defaults.in)]) };
  let look;
  map.set = (o = {}) => {
    Object.assign(map, { own: { in: { ...o.in }, out: { ...o.out } }, in: { ...defaults.in, ...o.in }, out: { ...defaults.out, ...o.out } });
    look = lookIn([layer(o.in), layer(defaults.in)]);
  };
  map.set(overrides);
  map.stageOf = s => look(s);
  map.intentOf = stage => (!stage || stage === 'new' ? 'held' : intentOfStage(stage));
  map.unmapped = s => (s && look(s) === undefined ? String(s.name ?? s.type ?? '') || null : null);
  return map;
}

// The tracker statuses a write to `status` lands on: the one of that name, else each that `alike(status, s)` takes (Linear: a
// status of the same type). Two or more is an open ask: the engine never guesses, and writes nothing there until one is picked.
export const fitsOf = (all, status, alike = () => false) => {
  if (status == null) return [];
  const same = all.find(s => statusKey(s.name) === statusKey(status));
  return same ? [same.name] : [...new Set(all.filter(s => alike(status, s)).map(s => s.name))];
};

// GET /api/statuses: each tracker status (`all`: { name, type, team }) with its meaning (open, held, closed, cancelled, or null
// when nothing maps it) now and by default, and each write with its status now and by default, the statuses it fits in each
// team, and an ask for each write that fits two or more statuses in a team, with none picked.
export const WRITES = WRITE_STAGES;
export function statusView(map, all, alike) {
  const means = (s, v) => (s.type === 'canceled' ? 'cancelled' : v === undefined ? null : map.intentOf(v)); // a cancelled type is closed for good
  const has = (m, k) => Object.keys(m ?? {}).some(x => statusKey(x) === statusKey(k));
  const teams = [...new Set(all.map(s => s.team ?? ''))];
  const statuses = all.map(s => ({ name: s.name, type: s.type ?? null, team: s.team ?? null, means: means(s, map.stageOf(s)), default: means(s, map.lookDefault(s)), own: has(map.own.in, s.name) }));
  const writes = WRITES.map(stage => {
    const status = map.out[stage] ?? null;
    return { stage, status, default: map.defaults.out[stage] ?? null, own: Object.hasOwn(map.own.out, stage), fits: Object.fromEntries(teams.map(t => [t, fitsOf(all.filter(s => (s.team ?? '') === t), status, alike)])) };
  });
  const asks = writes.flatMap(w => { const fits = [...new Set(Object.values(w.fits).filter(f => f.length > 1).flat())]; return fits.length ? [{ stage: w.stage, status: w.status, fits, picked: null }] : []; });
  return { statuses, writes, asks };
}

// Job, gate and skip rules from labels and titles, the same for every tracker.
export function ticketRules({ jobLabels = {}, defaultJob = 'build', designJob = null, designSkill = null, skipTitles = [], gateTitles = [], gateLabels = [] } = {}) {
  const skips = skipTitles.map(x => new RegExp(x)), gates = gateTitles.map(x => new RegExp(x));
  return {
    gated: gates.length > 0 || gateLabels.length > 0,
    isGate: (title, labels) => gates.some(r => r.test(title ?? '')) || labels.some(l => gateLabels.includes(l)),
    skipped: title => skips.some(r => r.test(title ?? '')),
    // A label picks the job: one named in jobLabels, then a `job:` label, then the default.
    // With no label: a ticket whose result is a look the owner picks or approves takes the design job, when the config names one
    // (`designJob`, src/roles.mjs asksLook); it needs no pull request.
    jobOf(labels, text = null) {
      for (const n of labels) if (Object.hasOwn(jobLabels, n)) return jobLabels[n];
      const tagged = labels.find(n => n.startsWith('job:'));
      return tagged ? tagged.slice(4) : designJob && text && (designAudit(text, designSkill) || (asksLook(text) && !auditTitle(text) && !smallFix(text))) ? designJob : defaultJob;
    },
  };
}

// What a ticket's labels, title, body and state make of it, the same for every tracker. `kids`: it has child tickets; `gone`:
// archived or removed. An outcome head (a ticket with children, or a "Parent: ..." title with Done-when lines and no child yet)
// runs `parentJob`, the outcome review, never a build; its repository is its own repo: label only, never the team default, and it
// may name several (src/router.mjs places it by them). A ticket to build with two repo: labels is refused. A missing repository is
// not an unknown one (src/unstick.mjs finds it or asks). `tail` goes last in the ticket, so its content hash keeps its key order.
const REPO_NAME = /^[A-Za-z0-9_.-]+$/;
export function ticketParts({ title, body, labels, kids, parent, teamRepo, state, gone = false, rules, map, repos, repoInfo, parentJob }) {
  // A label that is the GitHub name of a known repository stands for its key; any other name is kept, so it is held with its reason.
  const repoLabels = labels.filter(n => n.startsWith('repo:')).map(n => n.slice(5)).map(r => knownRepo(r, repos, repoInfo) ?? r);
  const gate = !kids && !!parent && rules.isGate(title, labels);
  const head = !!kids || (!gate && /^\s*parent:/i.test(title ?? '') && /^\s*(#+\s*)?done when\b/im.test(body ?? ''));
  // A repo: name the ticket schema cannot hold (a slash, a space) is no repository: it would fail every upsert of the ticket.
  const badRepo = repoLabels.find(r => !REPO_NAME.test(r));
  const refused = repoLabels.length > 1 && !head ? `two repo labels: ${repoLabels.join(', ')}` : badRepo !== undefined ? `repo label ${JSON.stringify(badRepo.slice(0, 60))} is no repository name` : null;
  const repo = repoLabels.length > 1 || badRepo !== undefined ? undefined : repoLabels[0] ?? (head ? undefined : teamRepo);
  const job = head ? parentJob : gate || refused || rules.skipped(title) || (repos && repo && !repos.includes(repo)) ? null : rules.jobOf(labels, { title, body });
  const stage = gone ? 'stopped' : map.stageOf(state), unmapped = !gone && map.unmapped(state);
  // Canceled and Duplicate: closed for good, whatever the config maps them to.
  const tail = { ...(rules.gated ? { kind: gate ? 'gate' : 'work' } : {}), intent: state?.type === 'canceled' ? 'cancelled' : map.intentOf(stage),
    ...(stage === 'ready' ? { stage } : {}), ...(refused ? { refused } : {}), ...(unmapped ? { unmapped } : {}) };
  return { repo, job, head, tail };
}

// The labels a new ticket is filed with: a gate gets the first gate label and nothing else; other work its job: label (when not
// the default), its repo: label, its stream: label and, where the tracker keeps roles as labels, a role: label each.
export function fileLabels({ kind, job, repo, stream = null, roles = [], defaultJob, gateLabels = [] }) {
  if (kind === 'gate') return gateLabels.length ? [gateLabels[0]] : [];
  return [...(job && job !== defaultJob ? [`job:${job}`] : []), ...(repo ? [`repo:${repo}`] : []), ...(stream ? [`stream:${stream}`] : []), ...roles.map(r => `role:${r}`)];
}
// A filed ticket as create returns it: the job it was filed for, and a gate runs no job.
export const filed = (ticket, job, kind) => ({ ...ticket, ...(job ? { job } : {}), ...(kind === 'gate' ? { kind, job: null } : {}) });

// A file's bytes put at a tracker's signed upload address (Linear's fileUpload), with the headers the tracker gave for it.
export async function putFile(fetchImpl, url, { type, data, headers = [] }) {
  if (!url) throw new Error('the tracker gave no upload address');
  const r = await fetchImpl(url, { method: 'PUT', headers: { 'content-type': type, 'cache-control': 'public, max-age=31536000', ...Object.fromEntries((headers ?? []).map(h => [h.key, h.value])) }, body: data });
  if (!r.ok) throw new Error(`the upload answered ${r.status}`);
}

// A file's bytes read from a tracker's own upload host with the tracker's key, at most `max` of them. The key goes to that host
// only: another address is refused and a redirect is not followed. Each refusal says why in words the ticket can show.
export async function getFile(fetchImpl, url, { host, key, max, timeoutMs = 120_000 }) {
  const to = new URL(url);
  if (to.protocol !== 'https:' || to.hostname !== host) throw new Error(`its address is not on ${host}`);
  const large = () => new Error(`too large (at most ${max / 1024 / 1024} MB)`);
  let r;
  try { r = await fetchImpl(url, { headers: { authorization: key }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
  catch { throw new Error('the upload host did not answer'); }
  if (!r.ok) throw new Error(`the upload host answered ${r.status}`);
  if (Number(r.headers.get('content-length') ?? 0) > max) throw large();
  const parts = []; let size = 0;
  try { for await (const part of r.body ?? []) { if ((size += part.length) > max) break; parts.push(part); } }
  catch { throw new Error('the download broke off'); }
  if (size > max) throw large();
  return { data: Buffer.concat(parts), type: String(r.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim() };
}

// One HTTP door to the tracker with its rate limit. A rate limit never sleeps the caller (the loop or a job): the call
// fails at once with the retry time, kept here, and every call before that time fails the same way without going out.
// When the budget is nearly gone the retry time is the reset; on a rate-limit answer it is the reset, else `waitMs`.
// `resetScale` turns the reset header into milliseconds (GitHub sends seconds); `resetOf(value)` reads another shape (Jira: an
// ISO time). A REST tracker passes `{ path, method }` per call: the path is added to `url`, and a call with no body sends none.
// An error carries the answer's HTTP `status`.
// While limited, one small call (`probe`) goes out at most once a minute: the tracker often answers again long before the reset it
// named (live, 2026-12-22: Linear answered 32 minutes before its reset), and a probe that is answered lifts the limit at once.
// `reserve`: while fewer calls than that are left before the reset, only writes (`isWrite`) go out, so answers and status moves
// still land. Each call that goes out is counted by its kind (`kindOf`) for an hour; `state()` gives the limit, the last answer's
// time (`okAt`) and those counts, most first. `onAnswer(remaining, reset)` sees each answer's budget headers.
export function limitedClient({ name, url, headers = {}, fetchImpl = (u, i) => http({ call: `tracker:${name}`, target: 'api', signIn: 'key' }, u, i), now = Date.now, minRemaining = 5, waitMs = 60_000, timeoutMs = 30_000,
  remainingHeader, resetHeader, resetScale = 1, resetOf = v => Number(v) * resetScale, isLimited = r => r.status === 429, errorsOf = () => null,
  probe = null, probeMs = 60_000, reserve = 0, isWrite = (body, o) => (o.method ?? 'POST') !== 'GET', kindOf = (body, o) => `${o.method ?? 'POST'} ${o.path || '/'}`.replace(/\d+/g, '#').split('?')[0],
  counter = callCounter(now), onAnswer = () => {} }) {
  const limit = { remaining: null, reset: null, retryAt: null, okAt: null, probedAt: 0 };
  const limited = (at = limit.retryAt, why = 'rate limit') => Object.assign(new Error(`${name}: ${why}, retry at ${clock(at, { now: now() })}`), { retryAt: at, tracker: name });
  const low = () => limit.remaining !== null && limit.reset > now();
  async function send(body, { path = '', method = 'POST' } = {}) {
    counter.add(kindOf(body, { path, method }));
    // the timeout: a half-open connection must not stall the loop
    const r = await fetchImpl(url + path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) });
    if (r.headers?.get) {
      const rem = r.headers.get(remainingHeader), reset = r.headers.get(resetHeader);
      if (rem !== null) limit.remaining = Number(rem);
      if (reset !== null) limit.reset = resetOf(reset);
      if (rem !== null) onAnswer(limit.remaining, limit.reset);
    }
    const j = await r.json().catch(() => ({}));
    if (isLimited(r, j)) { limit.remaining = 0; limit.probedAt = now(); limit.retryAt = limit.reset > now() ? limit.reset : now() + waitMs; onAnswer(0, limit.retryAt); throw limited(); }
    limit.retryAt = null; limit.okAt = now();
    const errors = errorsOf(j);
    if (errors) throw Object.assign(new Error(`${name}: ${errors.join('; ')}`), { status: r.status });
    if (r.ok === false) throw Object.assign(new Error(`${name}: HTTP ${r.status}`), { status: r.status });
    return j;
  }
  // The one small call of a limited client, at most once a minute; a fault of the probe leaves the limit as it was.
  async function ask(force = false) {
    if (!probe || !(force || limit.retryAt > now() || (low() && limit.remaining < minRemaining)) || now() - limit.probedAt < probeMs) return;
    limit.probedAt = now();
    await send(probe).catch(() => {});
  }
  async function request(body, o = {}) {
    await ask();
    if (limit.retryAt > now()) throw limited();
    if (low() && limit.remaining < minRemaining) { limit.retryAt = limit.reset; throw limited(); }
    if (low() && limit.remaining < reserve && !isWrite(body, o)) throw limited(limit.reset, 'rate limit near, calls kept for writes');
    return send(body, o);
  }
  const until = () => (limit.retryAt > now() ? limit.retryAt : low() && limit.remaining < minRemaining ? limit.reset : null);
  return Object.assign(request, {
    counter,
    probe: async () => { await ask(true); return request.state(); }, // asked by a waiting step: once a minute, limited or not
    state: () => ({ until: until(), okAt: limit.okAt, remaining: limit.remaining, reset: limit.reset, low: low() && limit.remaining < reserve, calls: counter.byKind() }),
  });
}

// The calls of the last hour by kind (src/controller.mjs names the top one on the board while a limit lasts).
export function callCounter(now = Date.now, hourMs = 3600_000) {
  const seen = [];
  const trim = () => { while (seen.length && seen[0][0] <= now() - hourMs) seen.shift(); };
  return {
    add(kind) { seen.push([now(), kind]); trim(); },
    byKind() { trim(); const n = new Map(); for (const [, k] of seen) n.set(k, (n.get(k) ?? 0) + 1); return [...n].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)); },
  };
}

// Reads with a key a pool lends, writes with the install's own key. `readKey.column` names the pool's
// column: `poolshark lend <column>` prints one JSON line { secret, lease, lease_ends_at }, and `poolshark report <lease>
// --remaining <n> --reset-at <time>` tells the pool each lent key's budget, so it lends the one with the most room. A lent key
// the tracker limits is reported with 0 left and the read goes on at once with the next lease; the engine keeps no list of keys.
// With no column, no room in the pool or no answer from it, the install's own key serves the read. A lent key lives in this
// closure only: never in an error, a log, a ticket or the database. `lentAuth(key)` is the authorization header of a lent key.
export function keyedClient({ key, lentAuth = k => k, readKey = null, run = exec, isWrite = (body, o) => (o.method ?? 'POST') !== 'GET', retryMs = 60_000, reportMs = 60_000, ...opts }) {
  const now = opts.now ?? Date.now, base = { ...opts, isWrite };
  const main = limitedClient({ ...base, headers: { ...opts.headers, authorization: key } });
  if (!readKey?.column) return main;
  const cmd = readKey.cmd?.length ? readKey.cmd : ['poolshark'];
  let held = null, retryAt = 0;
  const tell = (lent, remaining, reset, force = false) => {
    if (!lent.lease || (!force && now() - lent.told < reportMs)) return;
    lent.told = now();
    Promise.resolve().then(() => run(cmd[0], [...cmd.slice(1), 'report', String(lent.lease), '--remaining', String(Math.max(0, Math.floor(remaining))),
      '--reset-at', new Date(reset > now() ? reset : now() + 15 * 60_000).toISOString()], { timeout: 30_000 })).catch(() => {});
  };
  async function lease() {
    if (held && now() < held.until) return held;
    held = null;
    if (now() < retryAt) return null;
    try {
      const j = JSON.parse(String(await run(cmd[0], [...cmd.slice(1), 'lend', readKey.column], { timeout: 60_000 })).trim().split('\n').at(-1));
      const end = Date.parse(j?.lease_ends_at);
      if (!j?.secret || !Number.isFinite(end)) throw new Error('the pool lent no key');
      const lent = { lease: j.lease ?? null, until: end - 60_000, told: 0 };
      lent.call = limitedClient({ ...base, headers: { ...opts.headers, authorization: lentAuth(String(j.secret)) }, counter: main.counter,
        onAnswer: (remaining, reset) => tell(lent, remaining, reset, remaining === 0) });
      held = lent;
    } catch { retryAt = now() + retryMs; }
    return held;
  }
  async function request(body, o = {}) {
    if (!isWrite(body, o)) for (let i = 0; i < 3; i++) {
      const lent = await lease();
      if (!lent) break;
      try { return await lent.call(body, o); }
      catch (e) {
        // Limited, or refused (spent, or no such right): that lease ends here, and the next read takes another at once.
        if (!e?.retryAt && ![401, 403].includes(e?.status)) throw e;
        if (!e?.retryAt) tell(lent, 0, 0, true);
        if (held === lent) held = null;
      }
    }
    return main(body, o);
  }
  return Object.assign(request, { counter: main.counter, probe: main.probe, state: main.state });
}

// Write, then read back: a write with a stable id that fails because an earlier try already made it (its answer was
// lost) counts as done when `exists` finds it (and returns null); any other failure stands.
export const writeOnce = (write, exists) => writeOrUpdate(write, exists, () => null);
// The same, but a write that an earlier try already made is done again as an update (`update`), so its newest content stands.
export async function writeOrUpdate(write, exists, update) {
  try { return await write(); }
  catch (e) { if (await exists().catch(() => false)) return update(); throw e; }
}

// The outcomes an install works. Unset: every ticket is in scope. Set: a listed outcome, a ticket the engine already
// holds, a new top-level outcome, and any ticket under one of them (`parentOf` asks the tracker for a parent id, each answer kept).
// New: a ticket with no parent made at or after the scope's start (`createdOf(id)`, an ISO time), so an outcome filed on the
// tracker comes in with no listing. The start is stored once in the work database (`<name>:outcomes-from`, by `start`): an
// outcome made before it and not listed stays out.
export function outcomeScope(outcomes, parentOf, createdOf = () => null) {
  const cache = new Map(), sought = new Set();
  let reread = false; // a newly listed outcome: the next pull reads the whole board, for its tickets did not change
  let from = null;
  const known = (db, id) => !!(id && db?.ticket?.(id));
  const fresh = id => { const c = createdOf(id); return !!(from && c && c >= from); };
  async function ancestorIn(id, db) {
    if (known(db, id)) return true; // never cached: a ticket the engine holds now may not be held later
    if (!cache.has(id)) {
      if (outcomes.includes(id)) cache.set(id, true);
      else { const up = await parentOf(id); cache.set(id, up ? await ancestorIn(up, db) : fresh(id)); }
    }
    return cache.get(id);
  }
  return {
    known, get on() { return !!outcomes; },
    // The time new top-level outcomes count from: set at the first pull that has a database, then kept.
    start(db, name, at) { if (!db || !outcomes) return; const k = `${name}:outcomes-from`; if (db.kv(k) === null) db.kv(k, at); from = db.kv(k); },
    async has(id, parentId, db) { return !outcomes || outcomes.includes(id) || known(db, id) || (parentId ? ancestorIn(parentId, db) : fresh(id)); },
    // listed outcomes the engine does not hold yet, each asked for with one whole read; `whole` says this pull reads all
    missing: db => (db && outcomes ? outcomes : []).filter(id => !sought.has(id) && !known(db, id)),
    whole: missing => reread || missing.length > 0,
    read(missing) { reread = false; for (const id of missing) sought.add(id); },
  };
}

// Whole reads: the first pull of the process, then one every `everyMs`, so a change the tracker's change time misses (a
// rename, a removed link) is taken within that time. `done()` is called once the read is stored; a failed read stays due.
export function wholeEvery(everyMs, now = Date.now, key = null) {
  let last = null;
  // With a `key`, the time of the last whole read is kept in the work database, so a restart does not read everything again: the
  // limit of `everyMs` between two whole reads holds across restarts. A stored time ahead of the clock counts as due.
  const stored = db => { const v = key && db?.kv ? db.kv(key) : null; return v == null ? null : Number(v); };
  return {
    due(db) { last ??= stored(db); return last === null || now() - last >= everyMs || last > now(); },
    done(db) { last = now(); if (key && db?.kv) db.kv(key, String(last)); },
  };
}

// What a push just saw of a ticket's state, so its writes cost less. `same`: a read moments ago found it in that state (nothing to write; the ticket
// read then stands as the answer to the read after). `wrote`: a write answered with the ticket, which the read after it takes once, within seconds.
export function recentStates(now = Date.now) {
  const seen = new Map(), answers = new Map();
  return {
    saw: (id, name, ticket) => seen.set(id, { name, at: now(), ticket }),
    same(id, name) { const s = seen.get(id); if (!s || s.name !== name || now() - s.at >= 5000) return false; if (s.ticket) answers.set(id, { ticket: s.ticket, at: now() }); return true; },
    wrote(id, name, ticket) { seen.set(id, { name, at: now(), ticket }); answers.set(id, { ticket, at: now() }); },
    answer(id) { const a = answers.get(id); answers.delete(id); return a && now() - a.at < 2000 ? a.ticket : null; },
  };
}

// Polling with a read position: only items changed at or after the stored position are asked for. `page(since, after)`
// returns { items, next }; `visit(item, since, mark)` returns the item's events, or null to leave it out (`since` is null on
// a whole read; `mark` is the stored position either way). `linked(from)` returns { ids, newest }: more items to read
// with `page(since, after, ids)`, ones changed in a way the position cannot see, found from their own position (`<name>:links-since`, the read position
// until it has one, and again after each whole read). `partial`: a whole read that leaves some items out (closed ones) never moves the
// position, or an item left out that changed before the newest one read would never be asked for again. A ticket's change is judged by its content, not its time: an upsert whose payload (less
// `seen`) hashes the same as the last one stored writes nothing, and its event key is that hash. The position and the
// hashes live in the work database (`<name>:since`, `<name>:hash:<ticket>`) and move only on `events.commit()`, once the
// caller stored the events.
export async function pullChanged({ db, name, full = false, partial = false, page, visit, linked = null, changedAt = i => i.updatedAt, onCommit = () => {} }) {
  const key = `${name}:since`;
  const mark = db?.kv(key) ?? null, since = full ? null : mark;
  const events = [], hashes = new Map(), read = new Set();
  let after = null, newest = since;
  const take = async i => {
    read.add(i.id);
    const got = await visit(i, since, mark);
    if (!got) return false;
    for (const ev of got) {
      if (ev.type === 'ticket.upsert') {
        const { seen, ...content } = ev.payload;
        const h = createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 16);
        if ((db?.kv(`${name}:hash:${ev.ticket}`) ?? null) === h || hashes.get(ev.ticket) === h) continue;
        hashes.set(ev.ticket, h);
        // Content that comes back to an earlier state (a link added, then removed) is a change again: its key gets the time.
        ev.key = `${name}:${ev.ticket}:${h}`; if (db?.event?.(ev.key)) ev.key += `:${Date.now()}`;
      }
      events.push(ev);
    }
    return true;
  };
  do {
    const { items, next } = await page(since, after);
    for (const i of items) { await take(i); if (!newest || changedAt(i) > newest) newest = changedAt(i); } // a dropped item moves the mark too: it is not asked for again
    after = next;
  } while (after);
  let links = null;
  if (since && linked) { // read again by id, never moving the position: an item changed since the pages above is the next pull's
    links = await linked(db?.kv(`${name}:links-since`) ?? since);
    const ids = links.ids.filter(id => !read.has(id));
    if (ids.length) { after = null; do { const { items, next } = await page(since, after, ids); for (const i of items) await take(i); after = next; } while (after); }
  }
  events.commit = () => {
    if (db && newest && !partial && newest !== db.kv(key)) db.kv(key, newest);
    if (db && !since) db.kvDelete(`${name}:links-since`); else if (db && links?.newest) db.kv(`${name}:links-since`, links.newest);
    if (db) for (const [t, h] of hashes) db.kv(`${name}:hash:${t}`, h);
    onCommit();
  };
  return events;
}

// A stop sign is the Backlog state (by type or name). Triage, whatever its type, and every unmapped state hold a ticket but are no sign.
export const isBacklog = s => !/triage/i.test(s?.name ?? '') && (s?.type === 'backlog' || /^backlog$/i.test(s?.name ?? ''));

// Only the owner parks: a ticket filed under another straight into Backlog, by an agent's call that named no
// status, was never moved there, so it goes to the ready status. One he moved there stays, and so does one made before
// `<name>:unpark-from` (the first pull that knew this rule). `moved()` asks the tracker whether its status ever changed.
export async function unpark({ db, name, issue, map, moveTo, moved }) {
  const from = db?.kv(`${name}:unpark-from`), ready = map.out.ready ?? 'Todo';
  if (!from || !issue.parent || !(issue.createdAt >= from) || !isBacklog(issue.state) || map.intentOf(map.stageOf(issue.state)) !== 'held') return issue;
  if (await moved() || !await writeStatus({ db, moveTo, id: issue.identifier, status: ready, cause: 'unpark' })) return issue;
  return { ...issue, state: { name: ready, type: 'unstarted' } };
}

// Sends the engine's stage changes since the last push back to the tracker: a move to `out[stage]`. A stopped stage names its cause
// (the stage entry's `cause`, src/db.mjs stopCause). A person's cancel (Drop it) and a listed close (duplicate, superseded, nothing left)
// write Canceled, the close with its comment first; a stop because a run failed keeps the tracker's status and gets one comment with the
// step and the error, recorded with its kind. Every status goes through writeStatus (src/status-write.mjs), which stores its cause first.
// The push position is `<name>:pushed`.
// `moveTo(id, status)` returns false when the tracker has no such status; `statusOf(id)` reads the status now.
// `read(id)` reads one ticket now, as a pull does (null when there is none). Each status write reads the ticket first and
// again after; each read is stored as a ticket event, the only way a tracker ticket's intent changes. A first read whose
// intent is not the one the engine holds is the owner's move since the last read: it wins, and the engine writes nothing over it.
// Last, the intents the engine owes the tracker (OWED_INTENT, src/stage.mjs) are written the same way.
// Behind a stop sign no status changes: after that first read, a ticket in Backlog (`inBacklog(id)`) or held by a sign (src/sign.mjs)
// gets nothing written, except Done after a merge; the write stays owed and is checked again on each push.
// An owed intent is the owner's own answer (parked tickets he said to do now, a done ticket taken back): it is written even to a
// ticket in Backlog, since lifting the park is the point, and with `intentOut` (the adapter's default statuses) when the config
// maps that stage to null. One it still has no status for stays owed with an alarm; it is never dropped in silence.
// `fits(id, status)`: the tracker statuses a write lands on for that ticket (fitsOf). Two or more is an open ask on the Statuses
// screen: nothing is written, one finding says so, and the write stays owed until the owner picks one.
const OWED_RECHECK_MS = 2 * 60_000;
export async function pushStages({ db, name, out, intentOut = {}, pushFrom = 'now', moveTo, comment, statusOf, read = null, inBacklog = null, scopeOf = () => '', fits = null }) {
  const stored = db.kv(`${name}:pushed`) ?? undefined;
  const pushed = stored !== undefined ? Number(stored) : (pushFrom === 'start' ? 0 : db.entrySeq());
  const keep = n => db.kv(`${name}:pushed`, n);
  if (stored === undefined) keep(pushed);
  const owed = `${name}:owed:`;
  const reads = new Map(); // the intent each ticket was last read with in this push: its event is applied at the next tick
  let n = 0;
  const apply = (id, t) => {
    if (!t) return;
    reads.set(id, t.intent);
    db.addEvent({ key: `${name}:read:${id}:${Date.now()}:${++n}`, source: name, type: 'ticket.upsert', ticket: id, payload: t });
  };
  const held = id => reads.get(id) ?? db.ticket(id)?.intent;
  const owe = id => { if (db.kv(`${owed}${id}`) === null) db.kv(`${owed}${id}`, 1); };
  // An open ask on the status (it fits two or more): the write waits, owed, and one note says why.
  const asked = async (id, status) => {
    const f = await fits?.(id, status) ?? [];
    if (f.length < 2) return false;
    db.addEntry({ ticket: id, kind: 'note', key: `ask:${scopeOf(id)}:${status}`, body: { text: `"${status}" fits ${f.join(', ')} in ${scopeOf(id)}. Pick one under Settings > Statuses: until then no ticket is moved there.` } });
    return true;
  };
  // Returns false when the write waits behind a stop sign or an open ask (it stays owed).
  const move = async (id, status, owned = false, why = {}) => {
    if (await asked(id, status)) { if (!owned) owe(id); return false; }
    const now = read ? await read(id) : null;
    // Done after a merge is the engine's own write: a tracker that already reads Done (its own link to the pull request closed it) is no
    // owner move. The write is made and recorded all the same, so the engine's Done never depends on the tracker's.
    const doneAgain = statusKey(status) === statusKey(out.done) && now?.intent === 'closed';
    if (now && held(id) && now.intent !== held(id) && !doneAgain) {
      apply(id, now);
      db.addEntry({ ticket: id, kind: 'note', key: `kept:${id}:${status}:${Date.now()}:${n}`, body: { text: `The owner moved this ticket in the tracker since the last read. That status is kept: "${status}" is not written.` } });
      return true;
    }
    if (statusKey(status) !== statusKey(out.done) && ((db.ticket(id) && signOf(db.ticket(id), x => db.ticket(x), x => db.children(x))) || (!owned && await inBacklog?.(id)))) { if (!owned) owe(id); return false; }
    const wrote = await writeStatus({ db, moveTo, comment, id, status, cause: why.cause ?? 'stage', by: why.by, text: why.text, ref: why.ref, current: now, stopped: out.stopped });
    if (wrote === 'kept' || wrote === 'refused') { db.kvDelete(`${name}:last:${id}`); return true; }
    db.kvJson(`${name}:last:${id}`, wrote ? statusKey(status) : ''); // the tracker already reads it as closed, or the write was not sent (one alarm)
    if (!wrote) db.addEntry({ ticket: id, kind: 'finding', key: `nostate:${scopeOf(id)}:${status}`, body: { error: `${name}: team ${scopeOf(id)} has no workflow state "${status}": map it in states.out` } });
    else if (read) apply(id, await read(id));
    return true;
  };
  // A stop whose run failed keeps the tracker's status and gets one comment, recorded with its kind (its key makes a repeat the same comment).
  const stopComment = async id => {
    const n = stopNote(db, id);
    db.addEntry({ ticket: id, kind: 'stopcomment', key: `stopcomment:${id}:${n.kind}`, body: { kind: n.kind, finding: n.finding, step: n.step } });
    await comment(id, n.text, `stop:${id}:${n.kind}`);
  };
  const list = db.entriesAfter(pushed, { kind: 'stage', source: name });
  for (const e of list) {
    try {
      if (e.body.stage === 'stopped') {
        const { cause = 'failed', by, text } = e.body;
        if (STOP_CAUSES.includes(cause) && cause !== 'failed') { if (out.stopped) await move(e.ticket, out.stopped, false, { cause, by, text, ref: e.seq }); } // a person's cancel or a listed close
        else await stopComment(e.ticket); // a failed run (or a cancelled run no rule names): the status stays
      } else if (out[e.body.stage]) {
        // A status equal to the last one pushed for this ticket reads and writes nothing (a waiting-to-running flip maps to In Progress again).
        const to = out[e.body.stage];
        if (statusKey(to) !== statusKey(out.done) && db.kvJson(`${name}:last:${e.ticket}`) === statusKey(to)) { keep(e.seq); continue; }
        await move(e.ticket, to);
      }
    } catch (err) {
      // An entry that keeps failing (a status the team lacks, a deleted item) must not block every later one: each try
      // is counted on an alarm row, so a restart keeps the count; after a few it is skipped and recorded on its ticket.
      if (db.alarm({ key: `pf:${e.seq}` }) < PUSH_TRIES) throw err;
      if (e.body?.stage === 'done') db.alarm({ key: `done-write:${e.ticket}`, ticket: db.ticket(e.ticket) ? e.ticket : null, text: `${e.ticket}: the engine could not write Done in ${name} after the merge, tried ${PUSH_TRIES} times: ${err.message ?? err}. It is owed and checked again.` });
      db.addEntry({ ticket: e.ticket, kind: 'finding', key: `push:${e.seq}`, body: { error: `${name}: could not write ${e.kind} back: ${err.message ?? err}` } });
      owe(e.ticket); // owed a level check against its derived stage
    }
    keep(e.seq); // saved per entry, so a failure part way resends nothing already sent
  }
  // Level check: a ticket whose entry was given up is compared with the tracker as it is now. The desired status is the
  // derived stage (its latest stage entry) mapped through `out`; the ticket moves only when the two differ.
  // A ticket owed a write costs tracker calls each time it is checked, and a push runs on every loop and every wake. So a ticket still
  // behind a stop sign is not asked about at all (the sign lifting is the engine's own record), and any other owed ticket is checked
  // at most once in OWED_RECHECK_MS (`<name>:owed-at:<id>`). A lifted sign makes the write due at once; any other change is seen within two minutes.
  const gap = `${name}:owed-at:`;
  for (const k of db.kvKeys(owed)) {
    const id = k.slice(owed.length);
    try {
      const want = out[db.entries(id, 'stage').at(-1)?.body?.stage];
      const t = db.ticket(id);
      if (want && statusKey(want) !== statusKey(out.done) && t && signOf(t, x => db.ticket(x), x => db.children(x))) continue; // behind a sign: no call
      if (want && await asked(id, want)) continue; // an open ask costs no call; the pick is taken at the next push
      if (want && Date.now() - Number(db.kv(`${gap}${id}`) ?? 0) < OWED_RECHECK_MS) continue;
      if (want && statusKey(await statusOf(id)) !== statusKey(want) && !await move(id, want)) { db.kv(`${gap}${id}`, String(Date.now())); continue; } // still behind a sign
      db.kvDelete(k); db.kvDelete(`${gap}${id}`);
    } catch { /* still owed: the next push checks again */ }
  }
  for (const k of db.kvKeys(OWED_INTENT)) {
    const id = k.slice(OWED_INTENT.length), want = db.kv(k), t = db.ticket(id);
    if (t && t.source !== name) continue;
    try {
      const status = want === 'held' ? PARKED : out[STAGE_OF_INTENT[want]] ?? intentOut[STAGE_OF_INTENT[want]];
      if (t && held(id) !== want) {
        if (!status) throw new Error('no tracker status is mapped for it');
        let why = {};
        try { why = (db.kvJson(`${STOP_WHY}${id}`) ?? {}); } catch {}
        if (!await move(id, status, true, want === 'cancelled' ? why : { cause: 'intent' })) continue; // owed until the sign is off
      }
      db.kvDelete(k); db.clearAlarm(`owed:${id}`);
    } catch (err) { db.alarm({ key: `owed:${id}`, ticket: id, text: `${name}: could not write the ${want} status: ${err.message ?? err}`, error: err }); }
  }
  return list.length;
}
