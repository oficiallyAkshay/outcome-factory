// What a proof line's readers share (owner, 2026-12-20): the lock and the record of a line's last proof check. The proof check run
// (src/proof-read.mjs) is the only reader of a proof; this file keeps, per line (kv), the record of its last check and the method
// note of its last good check-in.
import { lockOf, locksReads } from './proof-typed.mjs';
export { locksReads };

const METHOD = 'prooflook:method:', LAST = 'prooflook:last:';
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;

// The tickets under line `line` at any depth, each stamped with that line: the outcome's children on the line and everything filed
// under them, so a fixes outcome on a line holds its proof while its own build tickets are open.
// Kept until a ticket changes: a pass asks for each line many times. Read only.
export function ticketsUnder(db, outcome, line) {
  if (!db.viewMemo) return readUnder(db, outcome, line);
  const all = db.viewMemo('ticketsUnder', ['tickets'], () => new Map()), key = `${outcome}\n${line}`;
  return all.get(key) ?? all.set(key, readUnder(db, outcome, line)).get(key);
}
function readUnder(db, outcome, line) {
  const out = db.children(outcome).filter(t => [t.line].flat().includes(line)), seen = new Set([outcome, ...out.map(t => t.id)]);
  for (let i = 0; i < out.length; i++) for (const t of db.children(out[i].id)) if (!seen.has(t.id)) { seen.add(t.id); out.push(t); }
  return Object.freeze(out.map(t => Object.freeze({ ...t, line })));
}

// The one place that decides what open build tickets do to a line's proof (owner, 2026-12-24): { locked, waitsFor, open, holding }.
//   open, waitsFor: the build tickets under the line that are open (src/proof-typed.mjs lockOf); they hold the line's close.
//   locked: whether the proof may not be READ meanwhile (src/proof-typed.mjs locksReads): only a judged-text proof that runs more than
//   once a day, because each read pays for an agent. Every source code reads is never locked.
//   holding: the open ones that hold the line's close: those the proof check did not file. A fix it filed is known by its filing
//   record (src/fixes.mjs causes), never by its words; it goes on and ends by itself once the line closes.
export function lockOn(db, outcome, l) {
  const under = ticketsUnder(db, outcome, l.line), { waitsFor } = lockOf(under, l.line);
  return { locked: waitsFor > 0 && locksReads(l.proof), waitsFor, open: waitsFor, holding: waitsFor > 0 ? lockOf(under, l.line, ownFixes(db)).waitsFor : 0 };
}

// The ids of the fix tickets the proof check filed (src/fixes.mjs: kinds proof and unread), from their filing records: each open
// record `proofwhy:open:…` and `proofunread:open:…` holds one ticket id. `db` is the store or the list's reader (one read for the board).
// The store keeps the set until a stored value changes: each proof line asks for it. Shared: a reader does not change it.
export const OWN_FIXES = ['proofwhy:open:', 'proofunread:open:'];
export const ownFixes = db => {
  const read = () => new Set(OWN_FIXES.flatMap(p => [...db.kvPrefixed(p).values()]));
  return db.viewMemo ? db.viewMemo('ownFixes', ['intake'], read) : read();
};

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
