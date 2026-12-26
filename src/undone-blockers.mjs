// An open leftover ticket ("Build what X left undone") that has no build yet waits for its source X while X is open. A ticket the engine
// filed before this rule, or a gap a review filed, has no such link (live, 2026-12-26: two leftovers of one open ticket had no blocker
// after a once-only sweep). The sweep runs on each tick and links a source once: a link the owner took off is not put back. A ticket with
// a run or an open pull request is left alone. Returns the ids it linked.
import { ringOf } from './ring.mjs';
import { CLOSED_STAGE } from './stage.mjs';

const UNDONE = /^Build what (\S+) left undone/;
const settled = t => CLOSED_STAGE.includes(t.stage);
export async function blockUnbuiltLeftovers(db, adapters) {
  const linked = [];
  for (const t of db.tickets()) {
    const id = UNDONE.exec(t.title ?? '')?.[1], src = id && db.ticket(id);
    if (!src || settled(t) || settled(src) || (t.blockers ?? []).includes(src.id)) continue;
    const key = `undone-blocked:${t.id}:${src.id}`;
    if (db.entrySeq(key)) continue; // linked before: a link the owner took off stays off
    if (db.runsOf(t.id).length) continue; // a build began, or has a pull request
    if (ringOf(db.tickets(), t.id, src.id)) continue;
    await adapters.tracker?.block?.(src.id, t.id);
    if (!(db.ticket(t.id)?.blockers ?? []).includes(src.id)) db.upsertTicket({ id: t.id, source: t.source, blockers: [...(t.blockers ?? []), src.id] }, { by: 'engine' });
    db.addEntry({ ticket: t.id, kind: 'note', key, body: { text: `Waits for ${src.id}: it starts once ${src.id} is merged and done.` } });
    linked.push(t.id);
  }
  return linked;
}
