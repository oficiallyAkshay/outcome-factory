// What a proof line's readers share (owner, 2026-12-20): the lock, the After wait, the fault keys and the record of a line's last
// proof check. The proof check run (src/proof-read.mjs) is the only reader of a proof; this file keeps, per line (kv), the record of
// its last check (the heal ticket's brief reads it, src/proof-watch.mjs) and the method note of its last good check-in.
import { lockOf } from './proof-typed.mjs';

const METHOD = 'prooflook:method:', LAST = 'prooflook:last:';
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;
export const FAULT = 'prooffault:';
// The keys of the records that name a line's repair tickets (src/proof-watch.mjs): its heal ticket, and a gap's fix ticket.
export const HEAL = 'proofheal:', FIXGAP = 'prooflatefix:';

// A fault of the Proof row (row) clears once the row reads; one of a check-in (read), once a check-in reads. Here and not in
// src/proof-watch.mjs (which imports this file) so the two do not import each other.
export function clearFaults(db, outcome, l, kind) {
  for (const a of db.alarms(outcome)) if (a.key.startsWith(`${FAULT}${outcome}:${l.key ?? `#${l.line}`}:${kind}:`)) db.clearAlarm(a.key);
}

// The lines a line's After row names that are not done yet (met by a review or by their proof), by line number. Until they are done,
// the line's work cannot ship, so its readings are not judged: it neither fails nor turns late (owner's board, 2026-12-19).
export function waitsOn(l, lines) {
  if (!Array.isArray(l.after)) return [];
  return l.after.map(k => lines.find(x => x.key === k)).filter(p => p && p.state !== 'met' && p.mark?.state !== 'met').map(p => p.line);
}

// The lock of a line's proof (src/proof-typed.mjs lockOf): { locked, waitsFor }, locked while a build ticket under the line is open.
// A heal ticket, which finds why no reading came, is a repair of the proof and never locks it: it closes only on a reading.
export function lockOn(db, outcome, l) {
  const repair = new Set(db.entries(outcome, 'made').filter(e => e.key.startsWith(HEAL) || e.key.startsWith(FIXGAP)).map(e => e.body?.id));
  return lockOf(db.children(outcome), l.line, repair);
}

// The record of a line's last proof check: { at, result, refusals, error? }, or null before the first.
export function lastLook(db, outcome, l) { try { return JSON.parse(db.kv(LAST + lid(outcome, l))); } catch { return null; } }
export const lookMethod = (db, outcome, l) => db.kv(METHOD + lid(outcome, l));

// Write the record of a line's proof check, and the method note when its check-in read.
export function noteLook(db, outcome, l, record, method = null) {
  if (method) db.kv(METHOD + lid(outcome, l), method);
  db.kv(LAST + lid(outcome, l), JSON.stringify(record));
}

// A proof checked again at once when its lock opens: the why step filed a build ticket under the line (src/proof-why.mjs), and the
// scheduler (src/proof-schedule.mjs) makes it due at the unlock, then clears the mark.
const RECHECK = 'proofwhy:recheck:';
export const recheckOn = (db, outcome, l) => db.kv(RECHECK + lid(outcome, l), '1');
export const recheckDue = (db, outcome, l) => db.kv(RECHECK + lid(outcome, l)) !== null;
export const rechecked = (db, outcome, l) => db.kvDelete(RECHECK + lid(outcome, l));
