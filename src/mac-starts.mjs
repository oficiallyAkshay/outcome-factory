// One record for each start of a run that needs a Mac: the Mac it ran on, and whether it waited for the engine's Mac while the other
// Mac had a free slot. Nothing reads it to decide; `outcome-factory slots check --mac-starts` prints the count of starts since the last
// one that waited. A ticket is marked as waiting when a pass finds no place for it while a slot of the other Mac is free (so the
// other Mac could not take it: its repository or another need keeps it here); the mark goes with its next start.
import { needsOf, onlyHereNeeds } from './needs.mjs';
import { hostOf } from '../adapters/hosts.mjs';

export const MAC = 'mac', WAIT = 'macwait:';
// A run counts when its needs include `mac` or a need only the engine's Mac has by name (the sheet names in src/places.json that the
// other Mac lacks: the signed-in browser, the board data, the live engine, the desktop app, a long run). `job` names the run's own job
// when it differs from the ticket's (a proof check, a live check among them).
const needsMac = (db, ticket, remote, job = ticket?.job) => {
  if (!ticket || !remote) return false;
  const only = onlyHereNeeds();
  return needsOf(db, { ...ticket, job }, remote).some(n => n === MAC || only.includes(n));
};

// A pass gave the ticket no place. `freeOther`: the other Mac has a free slot now.
export function markMacWait(db, ticket, remote, freeOther, job = ticket?.job) {
  if (!freeOther || !needsMac(db, ticket, remote, job) || db.kv(WAIT + ticket.id) !== null) return false;
  db.kv(WAIT + ticket.id, db.now());
  return true;
}

// The run started at `where` (a host key; a Railway cell is no Mac). Writes one row; the wait mark is read and cleared.
export function recordMacStart(db, { run, ticket, where, job }, remote) {
  const host = hostOf(where), machine = host?.mac ? host.name : null;
  if (!machine || !needsMac(db, ticket, remote, job)) return false;
  const waited = db.kv(WAIT + ticket.id) !== null && !!host.home;
  db.kvDelete(WAIT + ticket.id);
  return db.macStart({ run, ticket: ticket.id, machine, waited });
}

// The starts since the last one that waited for the engine's Mac while the other Mac had a free slot (all of them when none did).
export function macStartsSinceWait(db) {
  const rows = db.macStartRows(), last = rows.findLastIndex(r => r.waited);
  return rows.length - (last + 1);
}
