// The engine's alarm pair, a leaf (it imports no engine file) so an adapter can raise and clear one too; src/intake.mjs
// re-exports it and files the fix ticket of an alarm that keeps coming back (escalateAlarms).

// An engine fault leaves one visible reason: an alarm keyed engine:<what> that the stream, status and doctor read. The next
// success of the same thing clears it. A database too broken to take the alarm leaves the log line only.
// `cause` is the short reason code when the fault has one; the fault itself says whether it is a short one (a wait).
export function fault(db, what, e, cause) { try { db.alarm({ key: `engine:${what}`, text: `${what}: ${e?.message ?? e}`, error: e instanceof Error || typeof e?.message === 'string' ? e : null, ...(cause && { cause }) }); } catch {} }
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
