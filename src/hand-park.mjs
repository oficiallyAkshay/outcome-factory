// A ticket a person parked while it was in progress (owner, 2026-12-22: two tickets moved to Backlog by hand, with a comment that a
// session finishes them, were asked about three minutes later with "Do them now" suggested, which would have built them twice).
// A tracker or app move that holds a ticket with a run is a park by hand: the engine itself never moves a started ticket to Backlog
// (it files in To Do, src/outcome-file.mjs; picks are filed in Backlog before any run, src/picks.mjs). The mark keeps when it
// happened, and goes when the ticket leaves the hold. src/unstick.mjs asks nothing about it for a day, then suggests leaving it
// parked and shows the newest comment written since the move; src/router.mjs names it on its outcome's card.
export const HAND_PARK = 'parked-by-hand:';
export const HAND_QUIET_MS = 24 * 3600_000;

// After a ticket event was applied: `before` is the stored row it replaced (undefined for a new ticket).
export function markHandPark(db, id, before) {
  const key = `${HAND_PARK}${id}`, t = db.ticket(id);
  if (t?.intent !== 'held') { if (db.kv(key) !== null) db.kvDelete(key); return; }
  if (!before || before.intent === 'held' || !db.runsOf(id).length) return;
  db.kv(key, String(db.now()));
}

// When a person parked the ticket (ms), or null: a ticket held some other way, or not held now.
export const handParked = (db, t) => {
  if (t?.intent !== 'held' || !db.kv) return null;
  const at = db.kv(`${HAND_PARK}${t.id}`);
  return at == null ? null : Number(at);
};

// The newest comment written on the ticket since `since`: the tracker's (`lastComment`, which leaves out the engine's own marked
// comments), else the newest note a person added on the board. It is shown, never read as an answer or an order. Null when none.
export async function commentSince(db, id, since, tracker) {
  const t = db.ticket(id);
  if (tracker?.lastComment && t?.source === tracker.name) {
    try { return await tracker.lastComment(id, since); } catch { return null; }
  }
  const n = db.entries(id, 'note').filter(e => e.at >= since && e.key?.startsWith('n:') && e.body?.text).at(-1);
  return n ? { text: n.body.text, at: n.at } : null;
}
