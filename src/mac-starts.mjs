// One record for each start of a run that needs a Mac: the Mac it ran on, and whether it waited for the engine's Mac while the other
// Mac had a free slot. Nothing reads it to decide; `outcome-factory slots check --mac-starts` prints the count of starts since the last
// one that waited. A ticket is marked as waiting when a pass finds no place for it while a slot of the other Mac is free (so the
// other Mac could not take it: its repository or another need keeps it here); the mark goes with its next start.
import { needsOf } from './needs.mjs';
import { ENGINE, OTHER } from './may-host.mjs';

export const MAC = 'mac', WAIT = 'macwait:';
const needsMac = (db, ticket, remote) => !!ticket && !!remote && needsOf(db, ticket, remote).includes(MAC);

// A pass gave the ticket no place. `freeOther`: the other Mac has a free slot now.
export function markMacWait(db, ticket, remote, freeOther) {
  if (!freeOther || !needsMac(db, ticket, remote) || db.kv(WAIT + ticket.id) !== null) return false;
  db.kv(WAIT + ticket.id, db.now());
  return true;
}

// The run started at `where` ('local' or 'remote'; a Railway cell is no Mac). Writes one row; the wait mark is read and cleared.
export function recordMacStart(db, { run, ticket, where }, remote) {
  const machine = where === 'local' ? ENGINE : where === 'remote' ? OTHER : null;
  if (!machine || !needsMac(db, ticket, remote)) return false;
  const waited = db.kv(WAIT + ticket.id) !== null && machine === ENGINE;
  db.kvDelete(WAIT + ticket.id);
  return db.macStart({ run, ticket: ticket.id, machine, waited });
}

// The starts since the last one that waited for the engine's Mac while the other Mac had a free slot (all of them when none did).
export function macStartsSinceWait(db) {
  const rows = db.macStartRows(), last = rows.findLastIndex(r => r.waited);
  return rows.length - (last + 1);
}
