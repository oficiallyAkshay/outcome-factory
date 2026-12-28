// Work that waits while a slot is free: the one alarm for it. A run waits for a slot from the first pass that found none for it
// (src/router.mjs SLOT_WAIT) until it goes on. Past a limit (limits.idleWaitSeconds, 2 minutes by default), while a place that is up
// has a free slot it may take, it is listed. A free slot of the other machine or of Railway counts for every run; a free slot of this
// machine counts only for a run this machine may take (mayLocal, from src/place.mjs seats().needed in the tick).
// The tick (src/controller.mjs) raises one alarm when the list holds for two ticks in a row, never in the first 2 minutes after an
// engine start, and clears it when the list is empty. Each raise is logged with its time; `outcome-factory slots check --idle-waits
// [--hours n]` prints how many fall in the window.
import { SLOT_WAIT, resumesIntoWork } from './router.mjs';
import { SIDE_JOBS } from './job-kinds.mjs';
import { DEFAULT_POLICY } from './policy.mjs';

export const IDLE_ALARM = 'slots:idle-wait';
export const IDLE_LOG = 'idlewait:raises';
export const IDLE_WAIT_MS = DEFAULT_POLICY.idleWait;
export const IDLE_START_MS = 120_000;
const KEEP_MS = 30 * 24 * 3600_000, KEEP_ROWS = 1000;
const PLACE_WORDS = { local: 'this machine', remote: 'the other machine', burst: 'Railway' };

// A wait that ends by itself later, or only by an answer or another ticket, is no wait for a slot.
const due = (u, now) => !u || (u.kind === 'time' ? !(Number(u.at) > now) : u.kind === 'event');

// free: the free slots of each place that is up ({ local, remote, burst }; a place that is down or held gives 0 or is left out).
// mayLocal(run): may this run take a free slot of this machine. Returns { runs: [{ run, ticket, since }], places: the places with a
// free slot that a listed run may take, oldestMs }; empty when no run may take a free slot.
export function idleWaits(db, { free = {}, limitMs = IDLE_WAIT_MS, now = db.now(), mayLocal = () => true } = {}) {
  const open = Object.keys(PLACE_WORDS).filter(k => Number(free[k]) > 0);
  if (!open.length) return { runs: [], places: [], oldestMs: 0 };
  const runs = [], used = new Set();
  for (const r of db.runsIn('waiting')) {
    if (SIDE_JOBS.has(r.job)) continue;
    const since = Number(db.kv(`${SLOT_WAIT}${r.id}`) ?? NaN);
    if (!Number.isFinite(since) || now - since <= limitMs) continue;
    const step = db.waitingStep(r.id);
    if (step && (!resumesIntoWork(db, r, step) || !due(step.output?.until, now))) continue;
    const its = open.filter(p => p !== 'local' || mayLocal(r));
    if (!its.length) continue;
    its.forEach(p => used.add(p));
    runs.push({ run: r.id, ticket: r.ticket, since });
  }
  runs.sort((a, b) => a.since - b.since);
  return runs.length ? { runs, places: open.filter(p => used.has(p)), oldestMs: now - runs[0].since } : { runs: [], places: [], oldestMs: 0 };
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
export const idleText = ({ runs, places, oldestMs }, free) => `${plural(runs.length, 'run')} wait for a slot while a slot is free, the oldest for ${plural(Math.floor(oldestMs / 60_000), 'minute')}: free slots on ${places.map(p => `${PLACE_WORDS[p]} ${free[p]}`).join(', ')}.`;

// One tick's check. state: { bootAt, seen } kept by the caller across ticks (seen: the ticks in a row the list held). Returns the list.
export function watchIdleWaits(db, { free, limitMs = IDLE_WAIT_MS, state, now = db.now(), mayLocal }) {
  const got = now - (state.bootAt ?? now) < IDLE_START_MS ? { runs: [] } : idleWaits(db, { free, limitMs, now, mayLocal });
  if (!got.runs.length) {
    state.seen = 0;
    if (db.alarmed(IDLE_ALARM).count) db.clearAlarm(IDLE_ALARM);
    return got;
  }
  state.seen = (state.seen ?? 0) + 1;
  if (state.seen < 2) return got;
  if (db.alarmed(IDLE_ALARM).count) return got; // raised once: it stays as it was said until it clears
  db.alarm({ key: IDLE_ALARM, text: idleText(got, free) });
  const log = (db.kvJson(IDLE_LOG) ?? []).filter(t => now - t < KEEP_MS);
  db.kvJson(IDLE_LOG, [...log, now].slice(-KEEP_ROWS));
  return got;
}

// `slots check --idle-waits`: the raises in the last `hours`.
export const idleRaises = (db, { hours = 24, now = db.now() } = {}) => (db.kvJson(IDLE_LOG) ?? []).filter(t => now - t <= hours * 3600_000).length;
