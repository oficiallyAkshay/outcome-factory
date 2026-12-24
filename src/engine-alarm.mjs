// The engine's alarm pair, a leaf (it imports no engine file) so an adapter can raise and clear one too; src/intake.mjs
// re-exports it. The fix ticket of an alarm that keeps coming back is filed by the alarm pass (src/alarm-fix.mjs).

// An engine fault leaves one visible reason: an alarm keyed engine:<what> that the stream, status and doctor read. The next
// success of the same thing clears it. A database too broken to take the alarm leaves the log line only.
// `cause` is the short reason code when the fault has one; the fault itself says whether it is a short one (a wait).
export function fault(db, what, e, cause) { try { db.alarm({ key: `engine:${what}`, text: `${what}: ${e?.message ?? e}`, error: e instanceof Error || typeof e?.message === 'string' ? e : null, ...(cause && { cause }) }); } catch {} }
// A fault the owner must act on, raised at each start with the same text: the standing alarm is left as it is, so its count
// stays the number of different faults and no fix ticket is filed for a restart (engine:instructions stood at 391 raises).
export function faultChanged(db, what, text) {
  try { if (db.alarms().some(a => a.key === `engine:${what}` && a.text === `${what}: ${text}` && a.count > 0)) return; } catch {}
  fault(db, what, text);
}
// An alarm key a release renamed: nothing raises or heals the old key any more, so its row would stand for ever and keep
// counting as a repeat (engine:instructions, renamed in pull request 858). Cleared at start, and it is no recovery.
export function retired(db, what) { try { db.clearAlarm(`engine:${what}`, { counted: false }); } catch {} }
// A fault of a thing read over the network (GitHub): one failed read is not an alarm, since the next read mostly works and the
// alarm would recover by itself (engine:github-poll recovered 3 times in a day). The alarm is raised at the FAIL_STREAK-th
// failure in a row; a success (healed) starts the count again.
export const FAIL_STREAK = 3;
const streaks = new Map();
export function faultSoon(db, what, e) { const n = (streaks.get(what) ?? 0) + 1; streaks.set(what, n); if (n >= FAIL_STREAK) fault(db, what, e); }
export function healed(db, what) { streaks.delete(what); try { db.clearAlarm(`engine:${what}`); } catch {} }

// The repeat rule of the alarm pass: this many raises, or recoveries within this many hours, of one cause file one fix ticket.
export const RECUR = { count: 3, hours: 24 };
