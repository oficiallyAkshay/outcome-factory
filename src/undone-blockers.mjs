// Once, at the update: each open leftover ticket ("Build what X left undone") that has no build yet, and whose source X is still
// open, waits for X (src/build-findings.mjs fileUndone does the same for each new one). A ticket with a run or an open pull request
// is left alone. Returns the ids it linked.
import { sourceOf } from './build-findings.mjs';
import { ringOf } from './ring.mjs';
import { CLOSED_STAGE } from './stage.mjs';

const DONE = 'undone-blockers:done';
const settled = t => CLOSED_STAGE.includes(t.stage);
export async function blockUnbuiltLeftovers(db, adapters) {
  if (db.kv(DONE)) return [];
  const linked = [];
  for (const t of db.tickets()) {
    const src = sourceOf(t) && db.ticket(sourceOf(t));
    if (!src || settled(t) || settled(src) || (t.blockers ?? []).includes(src.id)) continue;
    if (db.runsOf(t.id).length) continue; // a build began, or has a pull request
    if (ringOf(db.tickets(), t.id, src.id)) continue;
    await adapters.tracker?.block?.(src.id, t.id);
    if (!(db.ticket(t.id)?.blockers ?? []).includes(src.id)) db.upsertTicket({ id: t.id, source: t.source, blockers: [...(t.blockers ?? []), src.id] }, { by: 'engine' });
    db.addEntry({ ticket: t.id, kind: 'note', key: `undone-blocked:${t.id}:${src.id}`, body: { text: `Waits for ${src.id}: it starts once ${src.id} is merged and done.` } });
    linked.push(t.id);
  }
  db.kv(DONE, String(db.now()));
  return linked;
}
