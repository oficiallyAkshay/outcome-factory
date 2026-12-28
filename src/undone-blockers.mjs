// An open leftover ticket ("Build what X left undone") that has no build yet waits for its source X while X is open. A ticket the engine
// filed before this rule, or a gap a review filed, has no such link (live, 2026-12-26: two leftovers of one open ticket had no blocker
// after a once-only sweep). The sweep runs on each tick and links a source once: a link the owner took off is not put back. A ticket with
// a run or an open pull request is left alone. Returns the ids it linked.
import { ringOf, waitLink } from './ring.mjs';
import { CLOSED_STAGE } from './stage.mjs';

const UNDONE = /^Build what (\S+) left undone/;
const settled = t => CLOSED_STAGE.includes(t.stage);
// A leftover under another outcome than its source waits by the outcome link (src/ring.mjs waitLink): a ticket link across two outcomes is
// turned into one by the crossing fix and the sweep would never see it again (live, 2026-12-26: two leftovers of one open source had no
// blocker). A failure on one ticket never stops the ones after it.
// The leftovers of one ticket list, by their title: the list is the same frozen object until a ticket changes (src/db.mjs tickets), so a
// tick reads the titles of the board only after a ticket write, not on every pass.
const leftoversOf = new WeakMap();
const leftovers = all => {
  let found = leftoversOf.get(all);
  if (!found) leftoversOf.set(all, found = all.flatMap(t => { const id = UNDONE.exec(t.title ?? '')?.[1]; return id ? [[t.id, id]] : []; }));
  return found;
};
export async function blockUnbuiltLeftovers(db, adapters) {
  const linked = [];
  for (const [leftover, id] of leftovers(db.tickets())) {
    try {
      const t = db.ticket(leftover), src = t && db.ticket(id);
      if (!src || settled(t) || settled(src) || (t.blockers ?? []).includes(src.id)) continue;
      const key = `undone-blocked:${t.id}:${src.id}`;
      if (db.entrySeq(key)) continue; // linked before: a link the owner took off stays off
      if (db.runsOf(t.id).length) continue; // a build began, or has a pull request
      const all = db.tickets(), { waiter, blocker } = waitLink(all, t.id, src.id);
      if ((db.ticket(waiter)?.blockers ?? []).includes(blocker) || ringOf(all, waiter, blocker)) continue;
      await adapters.tracker?.block?.(blocker, waiter);
      if (!(db.ticket(waiter)?.blockers ?? []).includes(blocker)) { const w = db.ticket(waiter); db.upsertTicket({ id: waiter, source: w.source, blockers: [...(w.blockers ?? []), blocker] }, { by: 'engine' }); }
      db.addEntry({ ticket: t.id, kind: 'note', key, body: { text: `Waits for ${src.id}: it starts once ${src.id} is merged and done.` } });
      linked.push(t.id);
    } catch { /* this ticket is tried again on the next tick */ }
  }
  return linked;
}
