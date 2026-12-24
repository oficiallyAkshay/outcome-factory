// What a proof line's readers share (owner, 2026-12-20): the lock and the record of a line's last proof check. The proof check run
// (src/proof-read.mjs) is the only reader of a proof; this file keeps, per line (kv), the record of its last check and the method
// note of its last good check-in.
import { lockOf, locksReads } from './proof-typed.mjs';
export { locksReads };

const METHOD = 'prooflook:method:', LAST = 'prooflook:last:';
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;

// The tickets under line `line` at any depth, each stamped with that line: the outcome's children on the line and everything filed
// under them, so a fixes outcome on a line holds its proof while its own build tickets are open.
export function ticketsUnder(db, outcome, line) {
  const out = db.children(outcome).filter(t => [t.line].flat().includes(line)), seen = new Set([outcome, ...out.map(t => t.id)]);
  for (let i = 0; i < out.length; i++) for (const t of db.children(out[i].id)) if (!seen.has(t.id)) { seen.add(t.id); out.push(t); }
  return out.map(t => ({ ...t, line }));
}

// The one place that decides what open build tickets do to a line's proof (owner, 2026-12-24): { locked, waitsFor, open }.
//   open, waitsFor: the build tickets under the line that are open (src/proof-typed.mjs lockOf); they hold the line's close.
//   locked: whether the proof may not be READ meanwhile (src/proof-typed.mjs locksReads): only a judged-text proof that runs more than
//   once a day, because each read pays for an agent. Every source code reads is never locked.
export function lockOn(db, outcome, l) {
  const { waitsFor } = lockOf(ticketsUnder(db, outcome, l.line), l.line);
  return { locked: waitsFor > 0 && locksReads(l.proof), waitsFor, open: waitsFor };
}

// The record of a line's last proof check: { at, result, refusals, error? }, or null before the first.
export function lastLook(db, outcome, l) { try { return JSON.parse(db.kv(LAST + lid(outcome, l))); } catch { return null; } }
// A method that names a versioned engine folder (engine/0.59.7/...) runs that old engine in place of the proof's own command, so it
// is never kept nor handed on: the proof's command is read as written (template/index/proof-check.md).
export const staleMethod = m => typeof m === 'string' && /\bengine[\\/]v?\d+\.\d+\.\d+([\\/]|$)/.test(m);
export function lookMethod(db, outcome, l) { const m = db.kv(METHOD + lid(outcome, l)); return staleMethod(m) ? null : m; }

// Drop a stored method that names a versioned engine folder. True when one was dropped.
export function dropStaleMethod(db, outcome, l) {
  if (!staleMethod(db.kv(METHOD + lid(outcome, l)))) return false;
  db.kvDelete(METHOD + lid(outcome, l));
  return true;
}

// Write the record of a line's proof check, and the method note when its check-in read.
export function noteLook(db, outcome, l, record, method = null) {
  if (method && !staleMethod(method)) db.kv(METHOD + lid(outcome, l), method);
  db.kv(LAST + lid(outcome, l), JSON.stringify(record));
}

// A proof checked again at once when its lock opens: the why step filed a build ticket under the line (src/proof-why.mjs), and the
// scheduler (src/proof-schedule.mjs) makes it due at the unlock, then clears the mark.
const RECHECK = 'proofwhy:recheck:';
export const recheckOn = (db, outcome, l) => db.kv(RECHECK + lid(outcome, l), '1');
export const recheckDue = (db, outcome, l) => db.kv(RECHECK + lid(outcome, l)) !== null;
export const rechecked = (db, outcome, l) => db.kvDelete(RECHECK + lid(outcome, l));
