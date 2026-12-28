// What the engine keeps of the runs that must work on this machine, in the store, so an engine restart loses none of it.
//   the marks   `herewait:here` (a proof check or a review waits for a slot of this machine) and `herewait:builds` (a build or a design
//               that may run only here waits for one). A mark lives HERE_WAIT_MS and is made again while the wait lasts; the tick that finds
//               no such wait ends it at once. src/place.mjs localKeep reads the marks and says which kind leaves one local slot free.
export const HERE_WAIT = 'herewait:', HERE_LAST = 'herelast';
export const HERE_WAIT_MS = 3 * 60_000;

export function markHereWait(db, kind) {
  const was = db.kv(HERE_WAIT + kind);
  if (was === null || db.now() - Number(was) > HERE_WAIT_MS / 3) db.kv(HERE_WAIT + kind, String(db.now()));
}
export const clearHereWait = (db, kind) => { if (db.kv(HERE_WAIT + kind) !== null) db.kvDelete(HERE_WAIT + kind); };
export function hereWaiting(db, kind) {
  const at = db.kv(HERE_WAIT + kind);
  return at !== null && db.now() - Number(at) < HERE_WAIT_MS;
}
