// The shared tracker core: what every outside tracker adapter does the same way, written once. An adapter keeps only
// what is its tracker's own (sign-in, status defaults, poll timings, API calls, toTicket) and calls these parts.
// How to write an adapter: README.md next to this file. The contract every adapter passes: tests/tracker-contract.test.mjs.
import { createHash } from 'node:crypto';
import { intentOf as intentOfStage, OWED_INTENT, STAGE_OF_INTENT } from '../../src/stage.mjs';
import { PUSH_TRIES } from '../../src/policy.mjs';
import { signOf } from '../../src/sign.mjs';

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
export function statusMap(defaults, overrides = {}) {
  // Backlog is parked, not stopped: nobody started the ticket, so no config may map it to a stop (a stopped ticket reads as
  // failed or cancelled and can be refiled). A mapping to an open or ready intent stays; a stop or cancel becomes held.
  let layers = [];
  const look = s => { for (const m of layers) { const v = m.get(statusKey(s?.name)) ?? m.get(statusKey(s?.type)); if (v !== undefined) return v; } };
  const self = {
    defaults,
    stageOf: s => look(s),
    intentOf: stage => (!stage || stage === 'new' ? 'held' : intentOfStage(stage)),
    unmapped: s => (s && look(s) === undefined ? String(s.name ?? s.type ?? '') || null : null),
    // New overrides take effect at once, with no restart: the push reads `out` and each pull reads `stageOf` again.
    set(o = {}) {
      self.overrides = { in: { ...o.in }, out: { ...o.out } };
      self.in = { ...defaults.in, ...o.in }; self.out = { ...defaults.out, ...o.out };
      layers = [o.in ?? {}, defaults.in].map(m => new Map(Object.entries(m).map(([k, v]) => [statusKey(k), /^backlog$/i.test(k) && ['stopped', 'cancelled'].includes(v) ? 'held' : v])));
      return self;
    },
  };
  return self.set(overrides);
}

// The status a write by `name` goes to: the one of that name, else the one status of the same type, never one whose name holds a
// ticket (Triage, blocked, review, waiting, hold): a ticket filed there would sit for ever. Two or more of the type fit: the write
// is never guessed; it throws with `fits`, and the owner picks one (Settings > Statuses sets states.out). None: undefined.
const TYPE_OF = { todo: 'unstarted', inprogress: 'started', done: 'completed', canceled: 'canceled', cancelled: 'canceled', backlog: 'backlog' };
const UNSAFE = /triage|block|review|wait|hold|pause/i;
export const fitsOf = (all, name) => {
  const same = all.find(s => s.name === name) ?? all.find(s => statusKey(s.name) === statusKey(name)), type = TYPE_OF[statusKey(name)];
  return same ? [same] : type ? all.filter(s => s.type === type && !UNSAFE.test(s.name)) : [];
};
export function pickStatus(all, name, scope = '') {
  const fits = fitsOf(all, name);
  if (fits.length > 1) throw Object.assign(new Error(`${scope ? `team ${scope}: ` : ''}"${name}" fits ${fits.map(s => s.name).join(' and ')}. Pick one in Settings > Statuses.`), { kind: 'fatal', fits: fits.map(s => s.name) });
  return fits[0];
}

// The statuses screen (GET /api/statuses): each tracker status with what it means to the engine (open, held, closed,
// cancelled, or null when nothing maps it), its meaning with no override (`default`) and whether the owner set it (`own`);
// then each write (an engine stage) with the status it goes to and, by team, the statuses that fit it. `all`: [{ name, type, team? }].
export const WRITES = ['ready', 'running', 'waiting', 'done', 'stopped'];
export function statusView(map, all) {
  const bare = statusMap(map.defaults), own = new Set(Object.keys(map.overrides.in).map(statusKey));
  const meaning = (m, s) => { const st = m.stageOf(s); return st === undefined ? null : m.intentOf(st); };
  const teams = [...new Set(all.map(s => s.team ?? ''))];
  return {
    statuses: all.map(s => ({ name: s.name, type: s.type ?? null, ...(s.team ? { team: s.team } : {}), means: meaning(map, s), default: meaning(bare, s), own: own.has(statusKey(s.name)) })),
    writes: WRITES.map(stage => {
      const status = map.out[stage] ?? null;
      return { stage, status, default: map.defaults.out[stage] ?? null, own: stage in map.overrides.out,
        fits: Object.fromEntries(teams.map(t => [t, status == null ? [] : fitsOf(all.filter(s => (s.team ?? '') === t), status).map(s => s.name)])) };
    }),
  };
}

// Job, gate and skip rules from labels and titles, the same for every tracker.
export function ticketRules({ jobLabels = {}, defaultJob = 'build', skipTitles = [], gateTitles = [], gateLabels = [] } = {}) {
  const skips = skipTitles.map(x => new RegExp(x)), gates = gateTitles.map(x => new RegExp(x));
  return {
    gated: gates.length > 0 || gateLabels.length > 0,
    isGate: (title, labels) => gates.some(r => r.test(title ?? '')) || labels.some(l => gateLabels.includes(l)),
    skipped: title => skips.some(r => r.test(title ?? '')),
    // A label picks the job: one named in jobLabels, then a `job:` label, then the default.
    jobOf(labels) {
      for (const n of labels) if (Object.hasOwn(jobLabels, n)) return jobLabels[n];
      const tagged = labels.find(n => n.startsWith('job:'));
      return tagged ? tagged.slice(4) : defaultJob;
    },
  };
}

// One HTTP door to the tracker with its rate limit. A rate limit never sleeps the caller (the loop or a job): the call
// fails at once with the retry time, kept here, and every call before that time fails the same way without going out.
// When the budget is nearly gone the retry time is the reset; on a rate-limit answer it is the reset, else `waitMs`.
// `resetScale` turns the reset header into milliseconds (GitHub sends seconds).
export function limitedClient({ name, url, headers = {}, fetchImpl = fetch, now = Date.now, minRemaining = 5, waitMs = 60_000, timeoutMs = 30_000,
  remainingHeader, resetHeader, resetScale = 1, isLimited = r => r.status === 429, errorsOf = () => null }) {
  const limit = { remaining: null, reset: null, retryAt: null };
  const limited = () => Object.assign(new Error(`${name}: rate limit, retry at ${new Date(limit.retryAt).toISOString()}`), { retryAt: limit.retryAt });
  return async function request(body) {
    if (limit.retryAt > now()) throw limited();
    if (limit.remaining !== null && limit.remaining < minRemaining && limit.reset > now()) { limit.retryAt = limit.reset; throw limited(); }
    // the timeout: a half-open connection must not stall the loop
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (r.headers?.get) {
      const rem = r.headers.get(remainingHeader), reset = r.headers.get(resetHeader);
      if (rem !== null) limit.remaining = Number(rem);
      if (reset !== null) limit.reset = Number(reset) * resetScale;
    }
    const j = await r.json().catch(() => ({}));
    if (isLimited(r, j)) { limit.remaining = 0; limit.retryAt = limit.reset > now() ? limit.reset : now() + waitMs; throw limited(); }
    const errors = errorsOf(j);
    if (errors) throw new Error(`${name}: ${errors.join('; ')}`);
    if (r.ok === false) throw new Error(`${name}: HTTP ${r.status}`);
    return j;
  };
}

// Write, then read back: a write with a stable id that fails because an earlier try already made it (its answer was
// lost) counts as done when `exists` finds it (and returns null); any other failure stands.
export async function writeOnce(write, exists) {
  try { return await write(); }
  catch (e) { if (await exists().catch(() => false)) return null; throw e; }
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
    // The outcomes the workstreams list (the config reloads live): they are in scope at once, with no restart.
    include(ids) {
      if (!outcomes) return;
      const add = ids.filter(id => !outcomes.includes(id));
      if (add.length) { outcomes = [...outcomes, ...add]; cache.clear(); reread = true; }
    },
    async has(id, parentId, db) { return !outcomes || outcomes.includes(id) || known(db, id) || (parentId ? ancestorIn(parentId, db) : fresh(id)); },
    // listed outcomes the engine does not hold yet, each asked for with one whole read; `whole` says this pull reads all
    missing: db => (db && outcomes ? outcomes : []).filter(id => !sought.has(id) && !known(db, id)),
    whole: missing => reread || missing.length > 0,
    read(missing) { reread = false; for (const id of missing) sought.add(id); },
  };
}

// Whole reads: the first pull of the process, then one every `everyMs`, so a change the tracker's change time misses (a
// rename, a removed link) is taken within that time. `done()` is called once the read is stored; a failed read stays due.
export function wholeEvery(everyMs, now = Date.now) {
  let last = null;
  return { due: () => last === null || now() - last >= everyMs, done: () => { last = now(); } };
}

// Polling with a read position: only items changed at or after the stored position are asked for. `page(since, after)`
// returns { items, next }; `visit(item, since, mark)` returns the item's events, or null to leave it out (`since` is null on
// a whole read; `mark` is the stored position either way). `linked(from)` returns { ids, newest }: more items to read
// with `page(since, after, ids)`, ones changed in a way the position cannot see, found from their own position (`<name>:links-since`, the read position
// until it has one, and again after each whole read, which covers them). A ticket's change is judged by its content, not its time: an upsert whose payload (less
// `seen`) hashes the same as the last one stored writes nothing, and its event key is that hash. The position and the
// hashes live in the work database (`<name>:since`, `<name>:hash:<ticket>`) and move only on `events.commit()`, once the
// caller stored the events.
export async function pullChanged({ db, name, full = false, page, visit, linked = null, changedAt = i => i.updatedAt, onCommit = () => {} }) {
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
    for (const i of items) if (await take(i) && (!newest || changedAt(i) > newest)) newest = changedAt(i);
    after = next;
  } while (after);
  let links = null;
  if (since && linked) { // read again by id, never moving the position: an item changed since the pages above is the next pull's
    links = await linked(db?.kv(`${name}:links-since`) ?? since);
    const ids = links.ids.filter(id => !read.has(id));
    if (ids.length) { after = null; do { const { items, next } = await page(since, after, ids); for (const i of items) await take(i); after = next; } while (after); }
  }
  events.commit = () => {
    if (db && newest && newest !== db.kv(key)) db.kv(key, newest);
    if (db && !since) db.kvDelete(`${name}:links-since`); else if (db && links?.newest) db.kv(`${name}:links-since`, links.newest);
    if (db) for (const [t, h] of hashes) db.kv(`${name}:hash:${t}`, h);
    onCommit();
  };
  return events;
}

// A stop sign is the Backlog state (by type or name). Triage, whatever its type, and every unmapped state hold a ticket but are no sign.
export const isBacklog = s => !/triage/i.test(s?.name ?? '') && (s?.type === 'backlog' || /^backlog$/i.test(s?.name ?? ''));

// Sends the engine's stage changes since the last push back to the tracker: a move to `out[stage]`, and for a stop
// (which no status shows) a comment with its reason, one per ticket and stop kind. The push position is `<name>:pushed`.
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
export async function pushStages({ db, name, out, intentOut = {}, pushFrom = 'now', moveTo, comment, statusOf, read = null, inBacklog = null, scopeOf = () => '' }) {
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
  // Returns false when the write waits (behind a stop sign, or for the owner's pick of a status): it stays owed.
  const move = async (id, status, owned = false) => {
    const now = read ? await read(id) : null;
    if (now && held(id) && now.intent !== held(id)) {
      apply(id, now);
      db.addEntry({ ticket: id, kind: 'note', key: `kept:${id}:${status}:${Date.now()}:${n}`, body: { text: `The owner moved this ticket in the tracker since the last read. That status is kept: "${status}" is not written.` } });
      return true;
    }
    if (statusKey(status) !== statusKey(out.done) && ((db.ticket(id) && signOf(db.ticket(id), x => db.ticket(x), x => db.children(x))) || (!owned && await inBacklog?.(id)))) { if (!owned) owe(id); return false; }
    let took;
    // Two statuses fit the write: the owner is asked once (a finding) and the write stays owed until one is picked.
    try { took = await moveTo(id, status); } catch (e) { if (!e.fits) throw e; db.addEntry({ ticket: id, kind: 'finding', key: `fits:${scopeOf(id)}:${status}`, body: { error: `${name}: ${e.message}` } }); owe(id); return false; }
    if (!took) db.addEntry({ ticket: id, kind: 'finding', key: `nostate:${scopeOf(id)}:${status}`, body: { error: `${name}: team ${scopeOf(id)} has no workflow state "${status}": map it in states.out` } });
    else if (read) apply(id, await read(id));
    return true;
  };
  const list = db.entriesAfter(pushed, { kind: 'stage', source: name });
  for (const e of list) {
    try {
      if (e.body.stage === 'stopped') {
        const { error: why, kind = 'fatal', class: cls } = db.entries(e.ticket, 'finding').at(-1)?.body ?? {};
        await comment(e.ticket, `The engine stopped work on this ticket (${kind}${cls ? `, ${cls}` : ''})${why ? `: ${String(why).slice(0, 500)}` : '.'}`, `stop:${e.ticket}:${kind}`);
      }
      if (out[e.body.stage]) await move(e.ticket, out[e.body.stage]);
    } catch (err) {
      // An entry that keeps failing (a status the team lacks, a deleted item) must not block every later one: each try
      // is counted on an alarm row, so a restart keeps the count; after a few it is skipped and recorded on its ticket.
      if (db.alarm({ key: `pf:${e.seq}` }) < PUSH_TRIES) throw err;
      db.addEntry({ ticket: e.ticket, kind: 'finding', key: `push:${e.seq}`, body: { error: `${name}: could not write ${e.kind} back: ${err.message ?? err}` } });
      owe(e.ticket); // owed a level check against its derived stage
    }
    keep(e.seq); // saved per entry, so a failure part way resends nothing already sent
  }
  // Level check: a ticket whose entry was given up is compared with the tracker as it is now. The desired status is the
  // derived stage (its latest stage entry) mapped through `out`; the ticket moves only when the two differ.
  for (const k of db.kvKeys(owed)) {
    const id = k.slice(owed.length);
    try {
      const want = out[db.entries(id, 'stage').at(-1)?.body?.stage];
      if (want && statusKey(await statusOf(id)) !== statusKey(want) && !await move(id, want)) continue; // still behind a sign
      db.kvDelete(k);
    } catch { /* still owed: the next push checks again */ }
  }
  for (const k of db.kvKeys(OWED_INTENT)) {
    const id = k.slice(OWED_INTENT.length), want = db.kv(k), t = db.ticket(id);
    if (t && t.source !== name) continue;
    try {
      const status = out[STAGE_OF_INTENT[want]] ?? intentOut[STAGE_OF_INTENT[want]];
      if (t && held(id) !== want) {
        if (!status) throw new Error('no tracker status is mapped for it');
        if (!await move(id, status, true)) continue; // owed until the sign is off
      }
      db.kvDelete(k); db.clearAlarm(`owed:${id}`);
    } catch (err) { db.alarm({ key: `owed:${id}`, ticket: id, text: `${name}: could not write the ${want} status: ${err.message ?? err}` }); }
  }
  return list.length;
}
