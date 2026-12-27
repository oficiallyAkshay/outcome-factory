// The alarm pass: one pass in the tick files one fix ticket for each alarm cause that keeps coming back, through the fix index
// (src/fixes.mjs, the `alarm` entry). It replaces the old pass that counted recoveries of `engine:` alarms only.
//  - A cause of class `fix` is due when the open episodes of its rows hold RECUR.count raises together, or its rows recovered RECUR.count
//    times in RECUR.hours together, or one row has stood for STAND. Class `wait` acts only on the recoveries. Class `owner` files nothing.
//  - A wait alarm over GRACE past its end time ended by itself: the pass clears it, and that clear is no recovery.
//  - A cause has one record (kv `alarmcause:<cause>`): the ticket acted on. While it is open, or canceled, the cause files and sends
//    nothing more. Once it is done, counting starts again at the next engine start (the fix is live only then) and a cause raised again
//    gets one new ticket that names the finished one. A failed ticket that still holds counts as open.
//  - An alarm raised on an alarm fix ticket joins that ticket's cause. An alarm whose writer filed its own fix ticket (it marks the row
//    with db.alarmActed(key, 'fix <id>')) is adopted: that ticket is the cause's, and no second one is filed.
//  - No tracker, or no open outcome to file under: an `owner` alarm says so. A refused filing is held, with a growing wait.
// `survey` reads and writes nothing, so the pass and the check `alarms check unacted` read the same facts.
import { HOUR } from './time.mjs';
import { writeFix, coveredBy, FIXES, FIX_TITLE } from './fixes.mjs';
import { engineLine } from './filing-check.mjs';
import { ended, isOpenOutcome } from './board-facts.mjs';
import { fault, healed, RECUR } from './engine-alarm.mjs';
import { cleanCause, OLD_MERGE_ALARM } from './alarm-classes.mjs';

export const STAND = 3600_000, GRACE = 600_000, RECUR_SPAN = RECUR.hours * HOUR, HOLD = 30 * 60_000, HOLD_MAX = 12 * 3600_000;
const BOOT = Date.now(); // the start of this engine process
const CAUSE = 'alarmcause:', DUE = 'alarmdue:', HELD = 'alarmhold:', RAN = 'alarmpass:ran';
export { FIX_TITLE };

// The finished fixes of a cause: its stored prior, plus every finished alarm fix ticket on the board whose title names the cause (either form).
export function priorFixes(db, cause, entry) {
  const ids = new Set([entry?.prior, ...(entry?.priors ?? [])].filter(Boolean));
  for (const t of db.tickets()) if (FIX_TITLE.exec(t.title ?? '')?.[1] === cause && stateOf(t) === 'done') ids.add(t.id);
  return [...ids];
}

const read = (db, name) => { try { return JSON.parse(db.kv(name) ?? 'null'); } catch { return null; } };
const stateOf = t => !t ? 'done' : t.intent === 'cancelled' ? 'canceled' : t.intent === 'closed' || t.stage === 'done' ? 'done' : 'open';
const standing = (r, now) => r.count > 0 && r.text && now - r.last <= RECUR_SPAN; // a row last raised over a day ago waits until it is raised again
const recovered = r => { try { return JSON.parse(r.recovered_at ?? '[]'); } catch { return []; } };

function tally(rows, now, e) {
  const from = e?.from ?? 0, t = { raises: 0, recoveries: 0, stood: false, first: Infinity, last: 0, fix: false };
  for (const r of rows) {
    // After a finished fix, a recovery counts only for an episode raised since the restart: an alarm the old code raised and the new code
    // clears (one pass, one instant) says nothing about the fix.
    if (!e?.from || r.first >= from) t.recoveries += recovered(r).filter(x => x >= from && now - x <= RECUR_SPAN).length;
    if (standing(r, now) && r.class === 'fix' && r.last >= from) {
      t.fix = true;
      t.raises += r.first >= from ? r.count : Math.max(1, r.count - (e?.seen?.[r.key] ?? r.count));
      if (now - Math.max(r.first, from) >= STAND) t.stood = true;
    }
    if (standing(r, now)) { t.first = Math.min(t.first, r.first); t.last = Math.max(t.last, r.last); }
  }
  const why = [];
  if (t.fix && t.raises >= RECUR.count) why.push(`${t.raises} raises`);
  if (t.recoveries >= RECUR.count) why.push(`${t.recoveries} recoveries in ${RECUR.hours} hours`);
  if (t.fix && t.stood) why.push('a row has stood for 1 hour');
  return { ...t, why: why.join(', '), due: why.length > 0 };
}

// Every cause of the alarm rows, with its record and what it is: 'due' (the rule holds and nothing acts), 'quiet' (a ticket acts) or 'idle'.
export function survey(db, { now = db.now(), bootAt = BOOT } = {}) {
  const rows = db.alarmRows(), byTicket = new Map(), groups = new Map(), joined = [];
  for (const name of db.kvKeys(CAUSE)) { const e = read(db, name); if (e?.ticket) byTicket.set(e.ticket, name.slice(CAUSE.length)); }
  for (const r of rows) {
    if (!r.cause || !['fix', 'wait'].includes(r.class) || OLD_MERGE_ALARM.test(r.key)) continue; // a retired merge alarm, left in a store or restored from a copy, files nothing
    if (r.key.startsWith('engine:stuck:')) continue; // a held step files nothing (src/failure.mjs holdFailure): its holds repeat by design
    if (r.count > 0 && r.ticket && db.ticket(r.ticket) && ended(db.ticket(r.ticket))) continue; // an alarm about a closed or canceled ticket
    if (r.count > 0 && !standing(r, now) && !recovered(r).length) continue;
    const on = r.count > 0 && r.ticket ? byTicket.get(r.ticket) : null;
    if (on) { joined.push({ row: r, cause: on, ticket: read(db, CAUSE + on).ticket }); continue; }
    if (!groups.has(r.cause)) groups.set(r.cause, []);
    groups.get(r.cause).push(r);
  }
  const out = [];
  for (const [cause, list] of groups) {
    let e = read(db, CAUSE + cause), save = false;
    if (!e) {
      const own = list.find(r => r.count > 0 && r.acted && /^fix \S+$/.test(r.action ?? ''));
      if (own) { e = { ticket: own.action.slice(4), at: now }; save = true; }
    }
    if (e?.ticket) {
      const s = stateOf(db.ticket(e.ticket));
      if (s === 'open' || s === 'canceled') { out.push({ cause, rows: list, entry: e, state: 'quiet', save }); continue; }
      if (!e.done) { e = { ...e, done: now }; save = true; }
      if (bootAt <= e.done) { out.push({ cause, rows: list, entry: e, state: 'quiet', save }); continue; }
      e = { prior: e.ticket, from: bootAt, seen: Object.fromEntries(list.filter(r => r.count > 0).map(r => [r.key, r.count])) };
      save = true;
    }
    const t = tally(list, now, e);
    out.push({ cause, rows: list, entry: e, state: t.due ? 'due' : 'idle', t, save });
  }
  return { groups: out.sort((a, b) => Math.min(...a.rows.map(r => r.first)) - Math.min(...b.rows.map(r => r.first))), joined, rows };
}

const byTicketCause = (db, id) => db.kvKeys(CAUSE).some(k => read(db, k)?.ticket === id);
const firstLine = t => [t?.line].flat().find(n => Number.isInteger(n)) ?? null;
function placeOf(db, rows, into, parentJob) {
  for (const r of rows) {
    const at = r.ticket && db.ticket(r.ticket);
    let own = null;
    for (let x = at, n = 0; x && n++ < 50 && !own; x = x.parent ? db.ticket(x.parent) : null) if (isOpenOutcome(db, x, parentJob)) own = x.id;
    if (own) return { under: own, line: r.ticket !== own ? firstLine(at) : null };
  }
  const home = into?.under && db.ticket(into.under);
  return home && !ended(home) ? { under: into.under, line: null } : null;
}

const unfiledKey = c => `alarm-unfiled:${c}`;
function owner(db, cause, why, text) { db.alarm({ key: unfiledKey(cause), text: `No fix ticket was filed for the recurring alarm cause ${cause}: ${text}`, cause: why }); }

// Run once per tick, where the tracker is at hand. Paused, it does nothing and the counts stay. Returns the ids it filed.
export async function actOnAlarms(db, adapters, { into = null, paused = false, bootAt = BOOT } = {}) {
  if (paused) return [];
  for (const r of db.alarmRows()) if (OLD_MERGE_ALARM.test(r.key)) db.dropAlarms(r.key);
  const now = db.now(), tracker = adapters?.tracker, filed = [];
  let refused = false, parentJob = tracker?.parentJob ?? 'review';
  for (const r of db.alarmRows()) if (r.class === 'wait' && r.count > 0 && r.until != null && now - r.until > GRACE) db.clearAlarm(r.key, { counted: false });
  // An alarm about a ticket that is done or stopped has nothing left to fix: it is cleared, and no fix is filed for it.
  for (const r of db.alarmRows()) if (r.count > 0 && r.ticket && db.ticket(r.ticket) && ended(db.ticket(r.ticket)) && !byTicketCause(db, r.ticket)) db.clearAlarm(r.key, { counted: false });
  const { groups, joined } = survey(db, { now, bootAt });
  const mark = (rows, id) => db.tx(() => { for (const r of rows) if (r.count > 0 && !(r.acted && r.action === `fix ${id}`)) db.alarmActed(r.key, `fix ${id}`); });
  for (const j of joined) mark([j.row], j.ticket);
  for (const g of groups) {
    const { cause } = g, hold = read(db, HELD + cause);
    if (g.state !== 'due') {
      if (g.save) db.kv(CAUSE + cause, JSON.stringify(g.entry));
      if (g.state === 'quiet' && g.entry.ticket) { mark(g.rows, g.entry.ticket); db.clearAlarm(unfiledKey(cause)); }
      if (g.state === 'idle') db.kvDelete(DUE + cause);
      continue;
    }
    if (!db.kv(DUE + cause)) db.kv(DUE + cause, String(now));
    if (hold && hold.until > now) { refused = true; continue; }
    const place = tracker?.create ? placeOf(db, g.rows, into, parentJob) : null;
    if (!place) { owner(db, cause, tracker?.create ? 'no-outcome' : 'no-tracker', tracker?.create ? 'config filing.alarms.under names no open outcome and the alarm sits under none.' : 'the engine has no tracker to file in.'); continue; }
    const priors = priorFixes(db, cause, g.entry), title = FIXES.alarm.title({ cause, priors }); // two finished fixes: one redesign ticket, never a third patch
    const cov = coveredBy(db, place.under, { title, repo: into?.repo ?? null });
    let id = cov;
    if (!id) {
      const t = g.t, rows = g.rows;
      try {
        ({ id } = await writeFix(db, adapters, 'alarm', { cause, under: place.under, line: place.line ?? engineLine(db, place.under), into, prior: g.entry?.prior ?? null, priors, why: t.why,
          keys: [...new Set(rows.map(r => r.key))].slice(0, 20), texts: [...new Set(rows.filter(r => r.count > 0).map(r => String(r.text).slice(0, 300)))].slice(0, 5),
          raises: t.raises, recoveries: t.recoveries, first: Number.isFinite(t.first) ? t.first : now, last: t.last || now }));
      } catch (e) {
        const tries = (hold?.tries ?? 0) + 1;
        db.kv(HELD + cause, JSON.stringify({ tries, until: now + Math.min(HOLD * 2 ** (tries - 1), HOLD_MAX) }));
        fault(db, 'alarm-fix', e); refused = true;
        continue;
      }
      filed.push(id);
    }
    db.tx(() => { db.kv(CAUSE + cause, JSON.stringify({ ticket: id, at: now, ...(cov && { covered: true }), ...(g.entry?.prior && { prior: g.entry.prior }) })); db.kvDelete(DUE + cause); db.kvDelete(HELD + cause); });
    mark(g.rows, id);
    db.clearAlarm(unfiledKey(cause));
  }
  if (!refused) healed(db, 'alarm-fix');
  if (!(now - Number(db.kv(RAN) ?? 0) < 60_000)) db.kv(RAN, String(now)); // one write a minute: the check reads it with a 10 minute margin
  return filed;
}

// The check `alarms check unacted`: one number, the goal 0 (docs/reference/alarms.md).
export function unactedCount(db, { now = db.now(), bootAt = BOOT } = {}) {
  let n = 0;
  const { groups } = survey(db, { now, bootAt });
  n += groups.filter(g => g.state === 'due' && now - Number(db.kv(DUE + g.cause) ?? now) > GRACE).length;
  const open = db.tickets().filter(t => FIX_TITLE.test(t.title ?? '') && !ended(t)), by = new Map(), norm = new Map();
  for (const t of open) {
    const c = t.title.match(FIX_TITLE)[1], k = cleanCause(c) || c;
    by.set(c, (by.get(c) ?? 0) + 1);
    norm.set(k, new Set([...(norm.get(k) ?? []), c]));
  }
  n += [...by.values()].filter(x => x > 1).length + [...norm.values()].filter(s => s.size > 1).length;
  for (const r of db.alarms()) {
    if (now - r.last > RECUR_SPAN) continue;
    if (!r.class) n++;
    else if (r.class === 'wait' && (r.until == null || now - r.until > GRACE)) n++;
  }
  const ran = Number(db.kv(RAN));
  if (!ran || now - ran > GRACE) n++;
  if (!db.kvKeys(CAUSE).some(k => read(db, k)?.ticket)) n++;
  return n;
}
