// The reset of an audit conductor, in the engine's own primitives. A conductor holds audits that must each come to the owner as a pick
// question before it is reviewed. The reset (1) takes every audit ticket under a full-audit conductor back for its pick (reopenForPicks:
// one question each, a repeat changes nothing), and (2) makes the conductor wait for that full-audit conductor: when the full audit is
// a child of the conductor, its Done-when line is linked (`line`); when it is not (the tracker owns the parent link), the conductor is
// blocked by it through the tracker, so the review of the conductor never starts before the full audit is done.
// Every step reads the stored fact first, so a second run changes nothing.
import { reopenForPicks } from './picks.mjs';
import { isGate } from './router.mjs';

const list = x => [x].flat().filter(Boolean);

export async function auditReset(db, conductor, { audits, line = null, tracker = null } = {}) {
  const head = db.ticket(conductor);
  if (!head) throw Object.assign(new Error(`no ticket ${conductor}`), { status: 404 });
  const out = { taken: [], skipped: [], blocked: false, linked: [], pending: [] };
  for (const full of list(audits)) {
    const a = db.ticket(full);
    if (!a) { out.pending.push(`no ticket ${full}`); continue; }
    // The audits: the work tickets directly under the full-audit conductor (a nested outcome is a conductor, never an audit).
    const parents = db.parentIds();
    for (const t of db.children(full).filter(t => !isGate(t) && !parents.has(t.id))) {
      const r = reopenForPicks(db, t.id);
      if (r.added) out.taken.push(t.id); else out.skipped.push([t.id, r.reason]);
    }
    if (a.parent === conductor) {
      if (line !== null && ![a.line].flat().includes(line)) { db.setLine(a.id, line); out.linked.push(a.id); }
    } else if (!(head.blockers ?? []).includes(full)) {
      if (!tracker?.block) { out.pending.push(`block ${conductor} by ${full} in the tracker`); continue; }
      await tracker.block(full, conductor);
      db.upsertTicket({ id: head.id, source: head.source, blockers: [...(head.blockers ?? []), full] });
      out.blocked = true;
    }
  }
  db.wake();
  return out;
}
