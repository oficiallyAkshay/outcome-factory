// `outcome-factory stops --hours <n> --repeats`: one number for how often a ticket started again with nothing changed
// (src/restart-gate.mjs). The goal is 0. Each part is computed again from the stored runs, entries and tickets.
import { partsOf, fromOwner } from './inputs.mjs';
import { CLEARED, OPEN_RUN } from './restart-gate.mjs';

const HOUR = 3600_000;
const ENDED = ['done', 'failed', 'cancelled', 'superseded'];
export const SIDE = ['filing', 'report', 'posthog-watch', 'proof-check']; // the jobs on their own clocks (src/router.mjs SIDE_JOBS): never judged or counted

const judged = r => !SIDE.includes(r.job);
const startedIn = (db, since) => db.runs().filter(r => r.started >= since && judged(r));

// The run of the same job that ended before this run started.
const before = (db, r) => db.runsOf(r.ticket).filter(x => x.job === r.job && x.id !== r.id && x.started < r.started && ENDED.includes(x.state)).at(-1) ?? null;
const everBefore = (db, r) => db.runsOf(r.ticket).some(x => x.job === r.job && x.id !== r.id && x.started < r.started);

// Part 1: runs started in the window that name no rule that allowed them.
export const unrecorded = (db, since) => startedIn(db, since).filter(r => !r.allowed).length;

// Part 2: runs that name a rule the stored facts do not bear out.
export function bearsOut(db, r) {
  const p = before(db, r), rule = r.allowed;
  if (rule === 'first') return !p || p.inputs == null;
  if (rule === 'new job') return !everBefore(db, r);
  if (!p) return false;
  const stop = db.entries(r.ticket, 'stopped').find(e => e.body.run === p.id)?.body ?? null;
  if (rule === 'a') return r.inputs == null || p.inputs == null || partsOf(p.inputs).core !== partsOf(r.inputs).core;
  if (rule === 'f') return db.entries(r.ticket, 'answer').concat(db.entries(r.ticket).filter(fromOwner)).some(e => e.at > p.ended) || (db.ticket(r.ticket)?.opened ?? 0) > (p.ended ?? 0);
  if (rule === 'b') {
    const named = stop?.on ?? [];
    return named.length > 0 && named.every(id => { const e = db.entries(id, 'stage').filter(x => ['done', 'stopped'].includes(x.body?.stage)).at(-1); return !!e && e.at > p.ended && e.at <= r.started; });
  }
  if (rule === 'c') {
    if (p.end_reason !== 'withdrawn') return true;
    if (p.withdrawn_by === 'waits' || p.withdrawn_by === 'fix') return false;
    if (p.withdrawn_by === 'order' && stop) {
      const tk = db.ticket(r.ticket) ?? {}, held = db.runs().filter(x => x.id !== r.id && x.lane === r.lane && judged(x) && x.started <= r.started && (x.ended == null || x.ended > r.started)).length;
      // A holder ended, a person's order moved the ticket, or a slot was free when it started (the count rose).
      return (stop.on ?? []).some(id => !OPEN_RUN.includes(db.run(id)?.state)) || stop.rank !== (tk.rank ?? 0) || stop.priority !== (tk.priority ?? 0) || held < (stop.slots ?? 0);
    }
    return true;
  }
  return rule === 'd' || rule === 'e'; // a retry time and a new release resume a waiting run under its own id: a start allowed so is never wrong
}
export const unbacked = (db, since) => startedIn(db, since).filter(r => r.allowed && !bearsOut(db, r)).length;

// Part 3: tickets started more than 3 times inside one hour, with the same record at the end of each of those runs: nobody changed anything.
export function loops(db, since) {
  const by = new Map();
  for (const r of startedIn(db, since)) (by.get(r.ticket) ?? by.set(r.ticket, []).get(r.ticket)).push(r);
  let n = 0;
  for (const runs of by.values()) {
    runs.sort((a, b) => a.started - b.started);
    for (let i = 0; i + 3 < runs.length; i++) {
      const w = runs.slice(i, i + 4);
      if (w[3].started - w[0].started <= HOUR && w.every(r => r.inputs != null && r.inputs === w[0].inputs)) { n++; break; }
    }
  }
  return n;
}

// Part 4: tickets for which a cause cleared more than 1 hour ago that the start plan (planState) would place now, and that have not started.
export function overdue(db, now, placed) {
  let n = 0;
  for (const k of db.kvKeys(CLEARED)) {
    const id = k.slice(CLEARED.length), c = JSON.parse(db.kv(k));
    if (!(c.at < now - HOUR) || !placed.has(id)) continue;
    if (db.runsOf(id).some(r => r.started > c.at)) continue;
    n++;
  }
  return n;
}

// The number: the four parts, plus 1 when no run started in the window at all.
export function repeats(db, { hours = 24, now = db.now(), placed = new Set() } = {}) {
  const since = now - hours * HOUR;
  const idle = db.runs().some(r => r.started >= since) ? 0 : 1;
  return unrecorded(db, since) + unbacked(db, since) + loops(db, since) + overdue(db, now, placed) + idle;
}
