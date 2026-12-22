// The cell records the adapters read and write: all kv rows, so an adapter needs no part of the scheduler. src/place.mjs places
// runs on top of these.
import { PLACE, DOWN, DOWN_WHY, HERE } from './remote.mjs';
import { CELL, LIMIT, LOST, FAR } from '../../src/burst.mjs';
import { fault, healed } from '../../src/engine-alarm.mjs';

export const placeOf = (db, id) => db.kv(`${PLACE}${id}`);

// The cell limits the owner set in the app (PUT /api/cells/limits), else the settings: remoteSlots.slots and burst.cells. Read on
// every placement, so a change applies with no restart; a lower limit starts nothing new and lets running work finish.
export const limitOf = (db, kind, fallback) => { const v = db.kv(`${LIMIT}${kind}`); return v === null ? fallback : Number(v); };

// The burst cells (adapters/agent/railway.mjs) the engine knows, each { id, state, url, startedAt, upAt, idleSince, run }.
export const burstCells = db => db.kvKeys(CELL).map(k => { try { return JSON.parse(db.kv(k)); } catch { return null; } }).filter(Boolean);

// A step on the other machine or a burst cell that must go back to the queue, or null when the fault `e` is the step's own: the job
// was not taken (remoteDown), or its burst cell went down while it held the run (LOST, adapters/agent/railway.mjs). The run loses its
// place and is placed again on the next tick (src/controller.mjs). The production host takes no new run for `downSec`; a burst cell
// that did not take the job is not used again. A refused call (exit 2) keeps the ticket here (HERE) and holds nothing else.
export function farLost(db, runId, e, downSec, ticketId = null) {
  const at = String(placeOf(db, runId) ?? ''), lost = db.kv(`${LOST}${runId}`);
  if (!e?.remoteDown && lost === null) return null;
  for (const k of [PLACE, FAR, LOST]) db.kvDelete(`${k}${runId}`);
  // A call the command does not accept (exit 2) is refused again as it is: the ticket's later runs stay here.
  if (e?.refused && lost === null) { if (ticketId) db.kv(`${HERE}${ticketId}`, `its job runner refused the step (${e.refused})`.slice(0, 500)); }
  else if (at.startsWith('burst:')) {
    const c = burstCells(db).find(x => x.id === at.slice('burst:'.length));
    if (c) db.kv(`${CELL}${c.id}`, JSON.stringify({ ...c, state: 'dead', run: null, why: 'it did not take the job' }));
  } else if (lost === null) farDown(db, downSec, e.reason ?? e.message);
  return Object.assign(new Error(lost !== null ? `the burst cell ${lost} went down while it held the run: ${e?.message ?? 'no words'}` : e.message), { kind: 'transient', remote: true, retryAt: db.now() });
}

// A hold of the production host keeps the command's reason line (GET /api/cells remoteDownReason). The holds are counted with no
// finished step there between them: the HOLDS_ALARM-th raises one engine alarm with the reason (src/engine-alarm.mjs fault; src/intake.mjs files
// a fix under filing.alarms.under when it keeps coming back); farUp, a finished step there, clears the count and the alarm.
export const HOLDS = 'remote:holds', HOLDS_ALARM = 3;
function farDown(db, downSec, why) {
  db.kv(DOWN, db.now() + downSec * 1000);
  db.kv(DOWN_WHY, String(why).slice(0, 600));
  if (db.alarm({ key: HOLDS }) === HOLDS_ALARM) fault(db, 'remote-down', `the other machine took no job ${HOLDS_ALARM} times in a row: ${String(why).slice(0, 600)}`);
}
export function farUp(db) {
  db.clearAlarm(HOLDS);
  healed(db, 'remote-down');
}
