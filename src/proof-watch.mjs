// What the engine does with a proof's state (src/proof-typed.mjs proofState): it marks the line. A red proof (not met, a check-in
// that misses after the target held, or one that could not be read) is explained by the why step of its proof check
// (src/proof-why.mjs), which alone files for it: nothing here files a ticket or asks the owner.
// The mark is stored on the line (db.markLine): { state (src/proof-typed.mjs STATES), reason, since (when counting began), from (the
// check-in the count restarted after), lock (the count of open build tickets under the line, while its proof is locked:
// src/proof-look.mjs lockOn) }. A locked line is never due; once unlocked, its count starts from that moment, and check-ins made
// before it never count. A line with a proof waits for another line's proof by its proof-met trigger, never by an After row.
import { proofState } from './proof-typed.mjs';
import { lockOn } from './proof-look.mjs';
export { lockOn };

// The state of line l's proof now, from its counted check-ins (those after the one its count restarted after) and its lock.
export function stateOf(db, outcome, l, lock, now) {
  if (lock.locked) return { state: 'locked', reason: `waits for ${lock.waitsFor} build ticket${lock.waitsFor > 1 ? 's' : ''} under it to be done` };
  if (l.state === 'met') return { state: 'met', reason: l.mark?.state === 'met' ? l.mark.reason : 'a review met the line' };
  const from = l.mark?.from ?? null;
  return proofState(l.proof, db.checkIns(outcome, l.line).filter(x => from == null || x.made > from), now, { due: l.due });
}

// The state of each proof line of an outcome, by line number: the engine's decision a review's line result never moves.
export function lineStates(db, outcome, now = db.now()) {
  const out = new Map();
  for (const l of db.lines(outcome)) if (l.proof) out.set(l.line, stateOf(db, outcome, l, lockOn(db, outcome, l), now));
  return out;
}

// Each proof line of an outcome, after its check-ins are kept and on the engine's tick: its mark. adapters and rules are kept for the
// callers' shape; nothing is filed here.
export async function proveLines(db, outcome) {
  const now = db.now();
  for (const l of db.lines(outcome)) {
    if (!l.proof) continue;
    const lock = lockOn(db, outcome, l), s = stateOf(db, outcome, l, lock, now);
    // A locked line counts no check-in: each one made before the unlock never counts, also one a proof read while locked stored
    // (src/proof-typed.mjs readsLocked), so a locked line is never met and never closed. Its count begins when its last build ticket
    // is done.
    const made = db.checkIns(outcome, l.line).map(x => x.made).filter(Number.isFinite);
    const from = lock.locked && made.length ? Math.max(...made, l.mark?.from ?? -Infinity) : l.mark?.from ?? null;
    const since = lock.locked ? l.mark?.since ?? now : l.mark?.lock ? now : l.mark?.since ?? now;
    const mark = { state: s.state, reason: s.reason, since, ...(from != null ? { from } : {}), ...(lock.locked ? { lock: lock.waitsFor } : {}) };
    if (JSON.stringify(mark) !== JSON.stringify(l.mark)) db.markLine(outcome, l.line, mark);
  }
}

// On each tick: the proof lines of every watched outcome, so a lock that opened or a due date that passed shows with no check.
export async function proofLooks(db) {
  const ids = new Set();
  for (const [id, lines] of db.watched()) if (lines.some(l => l.proof)) ids.add(id);
  // A line opened again whose mark still says met reads as met, so nothing would check it: its mark is read again too.
  for (const [id, lines] of db.proofLines()) if (lines.some(l => l.state === 'open' && l.mark?.state === 'met')) ids.add(id);
  for (const id of ids) if (db.ticket(id)?.intent === 'open') await proveLines(db, id);
}
