// What a proof line's readers share (owner, 2026-12-20): the lock and the record of a line's last proof check. The proof check run
// (src/proof-read.mjs) is the only reader of a proof; this file keeps, per line (kv), the record of its last check and the method
// note of its last good check-in.
import { lockOf } from './proof-typed.mjs';

const METHOD = 'prooflook:method:', LAST = 'prooflook:last:';
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;

// The lock of a line's proof (src/proof-typed.mjs lockOf): { locked, waitsFor }, locked while a build ticket under the line is open.
export const lockOn = (db, outcome, l) => lockOf(db.children(outcome), l.line);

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
