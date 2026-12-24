// The engine's alarm pair, a leaf (it imports no engine file) so an adapter can raise and clear one too; src/intake.mjs
// re-exports it and files the fix ticket of an alarm that keeps coming back (escalateAlarms).

import { createHash } from 'node:crypto';
import { isStopFault } from './error-kind.mjs';

// An engine fault leaves one visible reason: an alarm keyed engine:<what> that the stream, status and doctor read. The next
// success of the same thing clears it. A database too broken to take the alarm leaves the log line only.
export function fault(db, what, e) { try { db.alarm({ key: `engine:${what}`, text: `${what}: ${e?.message ?? e}` }); } catch {} }
// A fault of a thing read over the network (GitHub): one failed read is not an alarm, since the next read mostly works and the
// alarm would recover by itself (engine:github-poll recovered 3 times in a day). The alarm is raised at the FAIL_STREAK-th
// failure in a row; a success (healed) starts the count again.
export const FAIL_STREAK = 3;
const streaks = new Map();
export function faultSoon(db, what, e) { const n = (streaks.get(what) ?? 0) + 1; streaks.set(what, n); if (n >= FAIL_STREAK) fault(db, what, e); }
export function healed(db, what) { streaks.delete(what); try { if (db.clearAlarm(`engine:${what}`)) recovered(db, `engine:${what}`); } catch {} }

// An engine alarm that keeps recovering is a fault of its own: "no tick finished" recovered 22 times in a day and nothing kept the
// count. Each recovery of an engine alarm is counted per key; the RECUR.count-th within RECUR.hours files one fix ticket that names
// the alarm, its count and its window. While that ticket is open the key files nothing more and counts nothing; once it closes
// (done, closed, cancelled or stopped), the count starts again from zero.
export const RECUR = { count: 3, hours: 24 };
export const RECOVER = 'recover:';
export const recoveries = (db, name) => { try { const r = JSON.parse(db.kv(name) ?? 'null'); return { at: r?.at ?? [], ticket: r?.ticket ?? null }; } catch { return { at: [], ticket: null }; } };
function recovered(db, key) {
  const name = `${RECOVER}${key}`, r = recoveries(db, name);
  if (!r.ticket) db.kv(name, JSON.stringify({ at: [...r.at, db.now()], ticket: null }));
}

// A refused call is made once. A call answered "permission refused" or "not found" for a thing the settings name cannot succeed on
// a retry, so a timed pass goes through `guarded` with its name, its target (the repository or the tracker item) and its inputs: a
// hash of the settings it reads, the id of this engine start and the sign-in it uses. After a stop fault (src/error-kind.mjs) the
// inputs are stored and the call is skipped for that target while they stay the same. It never reopens on a timer. It is called
// once again when the inputs differ, when `forget` is called (the engine's own write that makes or changes the thing named, and
// POST /api/alarms/:key/retry), or at the engine's next start. A success clears the alarm; a new refusal counts from 1 again.
export const SKIPPED = Symbol('refused call skipped');
export const START_ID = `${process.pid}-${Date.now().toString(36)}`;
const STORE = 'refusal:', REFUSED = 'refused:';
export const refusedKey = (name, target) => `engine:${REFUSED}${name}:${target}`;
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const inflight = new Map(); // name:target -> the call in hand: two passes at once make one call

// Forget one refusal so the next pass calls once. True when one was held.
export function forget(db, name, target) {
  try { return db.kvDelete(`${STORE}${name}:${target}`); } catch { return false; }
}
// The same by the alarm's key (POST /api/alarms/:key/retry). False when the key is no refused alarm that stands.
export function retryRefused(db, key) {
  const k = String(key);
  if (!k.startsWith(`engine:${REFUSED}`) || !db.alarmed(k).count) return false;
  try { db.kvDelete(`${STORE}${k.slice(`engine:${REFUSED}`.length)}`); } catch {}
  return true;
}
// A target taken out of the settings has no refusal: its alarm and its stored inputs go.
export function pruneRefused(db, name, targets) {
  const keep = new Set([...targets].map(t => `${name}:${t}`)), head = `${STORE}${name}:`;
  try {
    for (const k of db.kvKeys(head)) if (!keep.has(k.slice(STORE.length))) { db.kvDelete(k); db.clearAlarm(`engine:${REFUSED}${k.slice(STORE.length)}`); }
  } catch {}
}

// `call({ login })` is made with the pool's lent sign-in first when the engine holds one (`lender`), and its error says which it used
// (`e.signIn`: 'lent' or 'login'). A refusal with a lent sign-in is made once more with the login in the same attempt; when that
// succeeds nothing is raised. Returns the call's value, or SKIPPED when the call was refused (now or before): the caller counts
// that target as not read. Any other error is thrown as before.
export async function guarded(db, { name, target, settings = null, signIn = 'login', lender = false, named = false, start = START_ID, log = m => console.error(m) }, call) {
  const id = `${name}:${target}`, store = `${STORE}${id}`, hash = digest({ settings, start, signIn });
  try { if (db.kv(store) === hash) return SKIPPED; } catch {}
  if (inflight.has(id)) return inflight.get(id);
  const run = (async () => {
    let held;
    try { held = await call({ login: false }); } catch (first) {
      let e = first;
      if (!isStopFault(e, { named })) throw e;
      if (lender && e.signIn !== 'login') {
        try { held = await call({ login: true }); e = null; } catch (second) { if (!isStopFault(second, { named })) throw second; e = second; }
      }
      if (e) {
        const untried = lender && e.signIn === 'login', answer = String(e.message ?? e).slice(0, 300);
        try {
          db.kv(store, hash);
          db.alarm({ key: refusedKey(name, target), text: `${name} of ${target} was refused: ${answer}. ${untried ? 'The engine holds another sign-in for this kind of call that was not tried. ' : ''}Give the permission or fix the setting. The engine asks again after a settings change, its next start or Try again.` });
        } catch (w) { log(`refused call ${id} not stored: ${w.message}`); throw e; }
        return SKIPPED;
      }
    }
    try { db.kvDelete(store); db.clearAlarm(refusedKey(name, target)); } catch {}
    return held;
  })().finally(() => inflight.delete(id));
  inflight.set(id, run);
  return run;
}
