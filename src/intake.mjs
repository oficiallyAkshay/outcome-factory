// Event intake: signed webhooks from the tracker and the code host (each adapter owns its mapping), and a poll with a cursor for when a hook is missed.
// Each payload becomes one engine event with a stable key, so a webhook and a pull of the same change add it once.
import { board, settled, outcomeKey } from './router.mjs';
import { layoutOf, modeOf } from './lanes.mjs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { hookSources } from '../adapters/hooks.mjs';
import { SCHEMAS } from './schema.mjs';
import { backoff } from './runner.mjs';
import { ENGINE_ROLE, engineLine } from './filing-check.mjs';
import { ended } from './board-facts.mjs';
import { fileOffTracker } from './off-tracker.mjs';
import { tellStuckProofs } from './proof-schedule.mjs';
import { fixRepeatingAlarms } from './alarm-fix.mjs';

const LIMIT = 1 << 20; // 1 MiB of body at most

export const cursor = (db, name, value) => db.kv(name, value);

export function verify(secret, raw, signature) {
  if (!secret || typeof signature !== 'string') return false;
  const got = signature.replace(/^sha256=/, '');
  if (!/^[0-9a-f]{64}$/i.test(got)) return false;
  const want = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(want, Buffer.from(got, 'hex'));
}

export const readRaw = req => readBytes(req).then(b => b.toString('utf8'));
// The body as bytes, at most `limit` of them (a file the app attaches: src/attachments.mjs).
export const readBytes = (req, limit = LIMIT) => new Promise((ok, no) => {
  const parts = []; let n = 0;
  // Over the limit: keep the socket and drain the rest unstored, so the 413 reaches the client. The reply does not close the connection:
  // a close while the client still writes resets the socket (ECONNRESET on Node 24) and the client never sees the 413.
  req.on('data', d => { n += d.length; if (n > limit) { parts.length = 0; no(Object.assign(new Error('too large'), { status: 413, code: 'payload_too_large' })); } else parts.push(d); });
  req.on('end', () => ok(Buffer.concat(parts)));
  req.on('error', no); req.on('aborted', () => no(Object.assign(new Error('aborted'), { status: 400 })));
});

export function createHooks(db, { tracker, prefix, now = () => Date.now(), ...secrets } = {}) {
  const reply = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const sources = Object.fromEntries(hookSources({ tracker, prefix }).map(h => [h.name, { ...h, secret: secrets[h.name] ?? process.env[`OF_${h.name.toUpperCase()}_WEBHOOK_SECRET`] }]));
  return Object.assign(async (req, res, name) => {
    const s = sources[name];
    if (!s) return reply(res, 404, { error: 'no hook', code: 'not_found' });
    if (!s.secret) return reply(res, 503, { error: 'hook has no secret', code: 'unavailable' });
    let raw;
    try { raw = await readRaw(req); } catch (e) { return reply(res, e.status ?? 400, { error: e.message, code: e.code ?? 'bad_request' }); }
    if (!verify(s.secret, raw, s.signature(req.headers))) return reply(res, 401, { error: 'signature', code: 'unauthorized' });
    let body;
    try { body = JSON.parse(raw); } catch { return reply(res, 400, { error: 'json', code: 'bad_request' }); }
    let ev;
    try { ev = s.event(body, { db, headers: req.headers, now }); } catch { return reply(res, 400, { error: 'bad hook body', code: 'bad_request' }); }
    if (ev?.refuse) return reply(res, 401, { error: ev.refuse, code: 'unauthorized' });
    if (!ev) return reply(res, 202, { ignored: true });
    return reply(res, 200, { added: db.addEvent(ev), key: ev.key });
  }, { names: Object.keys(sources) });
}

export function serial(onError = () => {}) {
  let chain = Promise.resolve();
  return fn => {
    let queued = false;
    return () => {
      if (queued) return chain;
      queued = true;
      chain = chain.then(async () => { queued = false; try { await fn(); } catch (e) { onError(e); } });
      return chain;
    };
  };
}

// The engine alarm pair and its recovery count live in a leaf, so an adapter can raise one (src/engine-alarm.mjs).
export { fault, faultSoon, healed, RECUR } from './engine-alarm.mjs';
import { fault, healed, RECUR, RECOVER, recoveries } from './engine-alarm.mjs';
import { guarded, SKIPPED } from './refused-call.mjs';

// Run once per tick, where the tracker is at hand. Returns the ids of the fix tickets it filed.
// into: { under, repo }, the outcome (config `filing.alarms`) that holds these fix tickets. On a board with work streams a
// ticket with no parent is in none and never runs, so without an open one nothing is filed and an alarm says so.
export async function escalateAlarms(db, tracker, { count = RECUR.count, hours = RECUR.hours, into = null, lanes = [] } = {}) {
  const filed = [];
  for (const name of db.kvKeys(RECOVER)) {
    const key = name.slice(RECOVER.length), r = recoveries(db, name);
    if (r.ticket) { if (ended(db.ticket(r.ticket))) db.kvDelete(name); continue; }
    const at = r.at.filter(x => db.now() - x <= hours * 3600_000);
    if (at.length < count || !tracker?.create) { if (at.length !== r.at.length) db.kv(name, JSON.stringify({ at, ticket: null })); continue; }
    const title = `Fix the recurring alarm ${key}`;
    const head = into && db.ticket(into.under);
    const under = head && !ended(head) ? into.under : null;
    const unfiled = `engine-unfiled:${key}`;
    if (!under && lanes.some(l => !l.catchAll)) {
      if (!db.alarmed(unfiled).count) db.alarm({ key: unfiled, text: `No fix ticket was filed for the recurring alarm ${key}: config filing.alarms.under names no open outcome, and a ticket outside every work stream never runs.` });
      continue;
    }
    db.clearAlarm(unfiled);
    const body = [`The engine alarm ${key} recovered ${at.length} times in ${hours} hours (from ${new Date(at[0]).toISOString()} to ${new Date(at.at(-1)).toISOString()}).`,
      'Each time the engine recovered by itself, so the repeat was not seen. Find why the alarm keeps firing and fix that cause.',
      `The engine files no other ticket for ${key} while this one is open; once it closes, the count starts again.`].join('\n\n');
    // The engine's own ticket: it carries the engine mark and the line of its outcome it serves (src/filing-check.mjs).
    const line = engineLine(db, under), roles = [ENGINE_ROLE];
    const { refused: _r, unmapped: _u, stage: _s, ...made } = await tracker.create({ title, body, parent: under, ...(under && into.repo ? { repo: into.repo } : {}), job: tracker.defaultJob ?? 'build', roles, key: `alarm:${key}:${at[0]}` });
    db.tx(() => {
      if (!db.ticket(made.id)) db.upsertTicket({ title, body, parent: under, blockers: [], job: tracker.defaultJob ?? 'build', ...made, line, roles, source: tracker.name ?? made.source ?? 'local' }, { by: 'engine' });
      else if (line !== null && db.ticket(made.id).line == null) db.upsertTicket({ id: made.id, source: db.ticket(made.id).source, line }, { by: 'engine' });
      db.kv(name, JSON.stringify({ at, ticket: made.id }));
    });
    filed.push(made.id);
  }
  return filed;
}
// A ticket nothing will ever run (no outcome, or no work stream that takes it) is said, not left to sit (owner, 2026-12-19): one
// alarm names them. A new one is given HOMELESS_GRACE first, for its filer to set the parent or add children. Streams that are
// off are left alone.
export const HOMELESS_GRACE = 30 * 60_000;
export function tellHomeless(db, lanes = []) {
  const all = db.tickets();
  const L = layoutOf(lanes ?? []), B = board(db, L, all);
  const off = new Set(L.lanes.filter(l => modeOf(l) === 'off').map(l => l.id));
  const found = !L.lanes.some(l => !l.catchAll) ? [] : all.filter(t => !settled(t) && (t.intent ?? 'open') === 'open'
    && (B.unplaced(t) || !B.route(t)) && !off.has(B.place.get(outcomeKey(t))?.lane));
  let seen = {};
  try { seen = JSON.parse(db.kv('homeless') ?? '{}'); } catch {}
  const next = Object.fromEntries(found.map(t => [t.id, seen[t.id] ?? db.now()]));
  if (JSON.stringify(next) !== JSON.stringify(seen)) db.kv('homeless', JSON.stringify(next));
  const late = Object.keys(next).filter(id => db.now() - next[id] >= HOMELESS_GRACE).sort();
  const names = late.slice(0, 10).join(', ') + (late.length > 10 ? ` and ${late.length - 10} more` : '');
  const text = late.length ? `Nothing will ever run ${names}: give ${late.length === 1 ? 'it' : 'each'} a parent outcome in a work stream, or move it to Backlog.` : null;
  const had = db.alarms().find(a => a.key === 'homeless');
  if (had && had.text !== text) db.clearAlarm('homeless');
  if (text && had?.text !== text) db.alarm({ key: 'homeless', text });
}
// A config key that changed since the engine started and applies only after a restart: one alarm each, "restart needed: <key>".
// A key changed back, or a restart, clears it.
export function restartNeeded(db, keys) {
  try {
    for (const a of db.alarms()) if (a.key.startsWith('engine:restart:') && !keys.includes(a.key.slice(15))) db.clearAlarm(a.key);
    for (const k of keys) if (!db.alarmed(`engine:restart:${k}`).count) db.alarm({ key: `engine:restart:${k}`, text: `restart needed: ${k}` });
  } catch {}
}
export function tickFinished(db) { try { db.meta('tick', db.now()); } catch { return; } healed(db, 'tick'); healed(db, 'stalled'); }
// A phase of a tick that finished moves the clock without clearing the alarm: a long tick that still makes progress is no hung tick.
export function tickProgress(db) { try { db.meta('tick', db.now()); } catch {} }
export function tickAge(db) { const at = Number(db.meta('tick') ?? 0); return at ? db.now() - at : null; }
// A watch that fires much later than its beat means the process was suspended (a sleeping Mac) or blocked, which is no hung tick:
// the clock then restarts at the wake, so the tick has one whole limit to finish. A hang keeps the beat and still alarms.
export function watchTick(db, limit, watch = {}, beat = 30_000) {
  const now = db.now();
  if (watch.at != null && now - watch.at > 3 * beat) watch.woke = now;
  watch.at = now;
  let age = tickAge(db);
  if (age != null && watch.woke != null) age = Math.min(age, now - watch.woke);
  if (age > limit) fault(db, 'stalled', `no tick finished for ${Math.round(age / 60_000)} minutes`);
}

const calls = ['pull', 'push'];
function record(db, call, err) {
  const prev = trackerHealth(db)?.[call] ?? {};
  const next = err ? { ...prev, error: err.message, failures: (prev.failures ?? 0) + 1, at: Date.now() } : { ok: Date.now(), error: null, failures: 0 };
  cursor(db, `tracker:${call}`, JSON.stringify(next));
  if (err && next.failures >= 5) db.alarm({ key: `tracker:${call}`, text: `the tracker ${call} keeps failing: ${err.message}`, error: err });
  else if (!err) db.clearAlarm?.(`tracker:${call}`);
  return next.failures;
}
export function trackerHealth(db) {
  const out = {};
  for (const c of calls) { const v = cursor(db, `tracker:${c}`); if (v) out[c] = JSON.parse(v); }
  return Object.keys(out).length ? out : null;
}

// One loop turn: pull from the tracker, tick the controller, push back. Paused, the pull and the tick still run (the controller then
// applies only ticket data and the owner's commands and starts nothing) and the push does not. A failing pull or push logs one line, is recorded for status
// and /api/stats, and never stops the tick, so events posted to /api/events still become tickets and jobs. After a failed pull the
// next waits, doubling per failure in a row. With webhooks registered (hooked), the pull is a slow fallback.
export async function pullAndTick({ cfg, db, adapters, ctl, hooked = false, faults }, { warn = m => console.error(m), pull: pulls = true } = {}) {
  const pull = trackerHealth(db)?.pull;
  const D = SCHEMAS.config.properties, due = !hooked || Date.now() - (pull?.ok ?? 0) >= (cfg.webhooks?.fallbackMinutes ?? D.webhooks.properties.fallbackMinutes.default) * 60_000;
  const wait = pull?.failures ? backoff(pull.failures + 1, (cfg.pullBackoffSeconds ?? D.pullBackoffSeconds.default) * 1000, (cfg.pullBackoffMaxMinutes ?? D.pullBackoffMaxMinutes.default) * 60_000) : 0;
  const backedOff = wait > 0 && Date.now() - (pull.at ?? 0) < wait;
  // Near a rate limit the calls left are kept for answers and status moves: the fallback read a webhook already covers is dropped.
  const saving = hooked && !!adapters.tracker?.limit?.()?.low;
  // A refused pull or push (a permission the tracker will not give) is made once, then skipped until the settings, the engine start or Try again changes it (src/refused-call.mjs).
  const refusable = (name, call) => guarded(db, { name, target: adapters.tracker.name, settings: cfg.adapters?.tracker ?? null, named: true }, call);
  if (pulls && adapters.tracker && due && !backedOff && !saving) {
    // The read position moves in the transaction that stores the events, so a crash between the two replays or loses none.
    try { const pulled = await refusable('tracker-pull', () => adapters.tracker.pull(db)); if (pulled !== SKIPPED) { db.tx(() => { for (const ev of pulled) db.addEvent(ev); pulled.commit?.(); }); record(db, 'pull'); } } catch (e) { warn(`tracker pull failed: ${e.message}`); const n = record(db, 'pull', e); faults?.connect(adapters.tracker.name, n, e); }
    // After each read: a board ticket that is not in the tracker is filed there and its copy closed (src/off-tracker.mjs).
    try { await fileOffTracker(db, adapters.tracker, { prefix: adapters.agent?.branchPrefix }); } catch (e) { warn(`tickets not in the tracker not checked: ${e.message}`); }
  }
  tickProgress(db);
  const started = await ctl.tick();
  tickProgress(db);
  try {
    const L = layoutOf(cfg.lanes ?? []), B = board(db, L), off = new Set(L.lanes.filter(l => modeOf(l) === 'off').map(l => l.id));
    tellStuckProofs(db, db.now(), { paused: t => off.has(B.route(t) ?? t.lane) });
  } catch (e) { warn(`stuck proofs not checked: ${e.message}`); }
  try { tellHomeless(db, cfg.lanes); } catch (e) { warn(`tickets with no home not checked: ${e.message}`); }
  // A recurring engine alarm files its fix ticket; paused, the engine files nothing (the count is kept).
  if (!cfg.paused) try { await escalateAlarms(db, adapters.tracker, { into: cfg.filing?.alarms, lanes: cfg.lanes }); } catch (e) { warn(`alarm escalation failed: ${e.message}`); }
  if (!cfg.paused) try { await fixRepeatingAlarms(db, adapters, { into: cfg.filing?.alarms }); } catch (e) { warn(`repeating alarm fix not filed: ${e.message}`); }
  tickProgress(db);
  // Paused, the engine reads the tracker and stores what it says, but sends nothing back: a push moves tickets in the tracker.
  if (!cfg.paused && adapters.tracker?.push) {
    try { if (await refusable('tracker-push', async () => (await adapters.tracker.push(db), true)) !== SKIPPED) record(db, 'push'); } catch (e) { warn(`tracker push failed: ${e.message}`); const n = record(db, 'push', e); faults?.connect(adapters.tracker.name, n, e); }
  }
  return started;
}

// Named periodic work with live due-times. `tasks` maps a name to { hours(): the interval now (0 or less is off), first: ms from start to the
// first run (default one interval), run }. `due()` reads the live config through those functions and runs what is due; while `paused()` is true
// it runs nothing. Call it from one timer. A change to an interval takes effect at the next call.
// With `db`, each task's last run is kept in its kv (periodic:<name>) and counted from after a restart, so an engine that an update restarts
// more often than the interval still runs the task; a task never seen before counts from this start (and its `first`) once.
export function periodic(tasks, { paused = () => false, now = Date.now, db = null } = {}) {
  const start = now();
  const last = {}, fresh = {};
  for (const name of Object.keys(tasks)) {
    const kept = Number(db?.kv(`periodic:${name}`) ?? NaN);
    if (Number.isFinite(kept)) last[name] = kept;
    else { fresh[name] = true; db?.kv(`periodic:${name}`, start); }
  }
  return async function due() {
    if (paused()) return [];
    const ran = [];
    for (const [name, t] of Object.entries(tasks)) {
      const ms = Number(t.hours()) * 3600_000;
      if (!(ms > 0)) continue;
      const since = last[name] ?? start;
      if (now() - since < (last[name] === undefined || fresh[name] ? (t.first ?? ms) : ms)) continue;
      last[name] = now(); delete fresh[name];
      db?.kv(`periodic:${name}`, last[name]);
      ran.push(name);
      // Not awaited: one slow task (a learning pass, a hung update) never holds the others. Each run has its own serial wrapper.
      try { Promise.resolve(t.run()).catch(e => console.error(`${name}: ${e?.message ?? e}`)); } catch (e) { console.error(`${name}: ${e?.message ?? e}`); }
    }
    return ran;
  };
}

// Once per version the tracker is read whole again, so a ticket takes what the pull had skipped (a parent or title change made while it was
// out of scope, a job derived by a newer rule). The read position is dropped, which makes the next pull a full one; a repeat does nothing.
export function rescanOnce(db, version) {
  if (!db?.kv || db.kv(`rescan:${version}`) != null) return false;
  db.kvDelete('linear:since');
  db.kv(`rescan:${version}`, new Date().toISOString());
  return true;
}
