// The stalled-tick clock (a leaf). The mark lives in the process, beside a copy in the database for readers of the meta table:
// a write the database refuses (a locked database) left the old mark in place, so a tick that ended well still looked hung and
// engine:stalled recovered 3 times in a day. The process holds the truth; the database copy is a courtesy.
const marks = new WeakMap();
const keyOf = db => db.shared ?? db; // the controller reads the board through db.shared: both handles are one board
export function markTick(db, at = db.now()) {
  marks.set(keyOf(db), at);
  try { db.meta('tick', at); } catch { /* the process keeps the mark */ }
  return at;
}
export function tickMark(db) {
  if (marks.has(keyOf(db))) return marks.get(keyOf(db));
  try { return Number(db.meta('tick') ?? 0) || 0; } catch { return 0; }
}
// A mark that is fresh is left alone, so a quiet tick writes nothing.
export function touchTick(db, within = 30_000) {
  try { const at = tickMark(db); if (!at || db.now() - at > within) markTick(db); } catch { /* the clock is a courtesy */ }
}
