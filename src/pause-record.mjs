// Who set a pause, when and why, and one notice to the owner when a pause begins. The engine pauses starts three ways:
// the owner's `paused` setting (`owner`), the load and disk guard (`guard`) and every account spent (`capacity`). Each pause
// keeps one record `pause:<way>` = { way, who, at, why } from its first moment to its end, and raises the owner alarm
// `pause:<way>` once, which the phone alert pass tells (a capacity pause has its own `capacity` alarm as its notice). A pause with no author is recorded as `unknown`.
import { clock } from './time.mjs';

export const PAUSE = 'pause:', WAYS = ['owner', 'guard', 'capacity'];
const clip = (v, n) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n); return s || null; };

export const pauseOf = (db, way) => db.kvJson(PAUSE + way);
export const pauses = db => WAYS.map(w => pauseOf(db, w)).filter(Boolean);
export const pauseText = (p, now = Date.now()) => `Starts are paused (${p.way}) by ${p.who} since ${clock(p.at, { now })}: ${p.why}.`;

// A pause begins: store who, when and why, and raise the notice. A pause already on record keeps its first record.
export function beginPause(db, way, { who = null, why = null, notice = true } = {}) {
  const had = pauseOf(db, way);
  if (had) return had;
  const rec = { way, who: clip(who, 80) ?? 'unknown', at: db.now(), why: clip(why, 200) ?? 'no reason given' };
  db.kvJson(PAUSE + way, rec);
  if (notice) db.alarm({ key: `pause:${way}`, text: pauseText(rec, db.now()), cause: way });
  return rec;
}

export function endPause(db, way) {
  if (!pauseOf(db, way)) return false;
  db.kvJson(PAUSE + way, null);
  db.clearAlarm(`pause:${way}`);
  return true;
}

// The pauses that start with no door of their own to write them: a hand edit of the settings file, the guard, every account spent.
// A pause that a door already recorded keeps that record.
export function syncPauses(db, { owner = false, guard = null, capacity = null } = {}) {
  const on = { owner: !!owner, guard: !!guard, capacity: !!capacity };
  const by = { owner: { who: null, why: null }, guard: { who: 'the engine', why: guard }, capacity: { notice: false, who: 'the engine', why: capacity && `every account is spent until ${clock(capacity, { now: db.now() })}` } };
  for (const w of WAYS) on[w] ? beginPause(db, w, by[w]) : endPause(db, w);
}
