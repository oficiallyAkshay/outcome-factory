// What the engine keeps of the runs that must work on this machine, in the store, so an engine restart loses none of it.
//   the marks   `herewait:here` (a proof check or a review waits for a slot of this machine), `herewait:reviews` (a review waits for a slot
//               of this machine alone, so a proof check leaves one free) and `herewait:builds` (a build or a design that may run only here
//               waits for one). A mark lives HERE_WAIT_MS and is made again while the wait lasts; the tick that finds
//               no such wait ends it at once. src/place.mjs localKeep reads the marks and says which kind leaves one local slot free.
//   the line    `herequeue`: the runs that wait for a slot of this machine, in the order the engine starts them, written by each tick.
//               The ticket list reads it (hereLines) and gives each ticket its place in line.
export const HERE_WAIT = 'herewait:', HERE_LAST = 'herelast', HERE_QUEUE = 'herequeue';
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

// The one order in which the engine starts what waits for a slot of this machine, and the one the ticket list counts places in:
// runs that go on (resumes) first, then the reviews in the order of the start plan (src/router.mjs), then the proof checks
// (src/controller.mjs startProofChecks: the oldest check first). Each part keeps the order it was given. Each entry: { id (the ticket), job, lane }.
export function startOrder({ goOn = [], checks = [], reviews = [] }) {
  const seen = new Set();
  return [...goOn, ...reviews, ...checks].filter(e => { const k = `${e.job}:${e.id}`; return seen.has(k) ? false : (seen.add(k), true); }).map(({ id, job, lane }) => ({ id, job, lane: lane ?? null }));
}
export function saveHereQueue(db, list, now = db.now()) {
  // The time is part of the text, so it is written again at most each minute: the same line does not touch the store.
  const was = readQueue(db), same = was && JSON.stringify(was.list) === JSON.stringify(list) && now - was.at < 60_000;
  if (!same) db.kv(HERE_QUEUE, JSON.stringify({ at: now, list }));
}
function readQueue(db) {
  try { const q = JSON.parse(db.kv(HERE_QUEUE) ?? 'null'); return q && Array.isArray(q.list) ? q : null; } catch { return null; }
}
// The place of each waiting ticket in the line of its work stream: Map ticket -> { job, place }. A place counts the waiting checks and
// reviews of the same work stream in the start order. A ticket that waits with both gives its review. A line older than a wait mark is gone.
export function hereLines(db) {
  const q = readQueue(db), out = new Map();
  if (!q || db.now() - q.at > 2 * HERE_WAIT_MS) return out;
  const count = new Map();
  for (const e of q.list) {
    const place = (count.get(e.lane) ?? 0) + 1;
    count.set(e.lane, place);
    if (e.job === 'review' || !out.has(e.id)) out.set(e.id, { job: e.job, place });
  }
  return out;
}
