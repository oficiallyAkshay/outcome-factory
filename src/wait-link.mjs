// The one door of every wait the engine writes (owner, 2026-12-21). A wait that would cross two outcomes is an outcome link
// (src/ring.mjs waitLink), except where one end sits under the fix outcome HOME (config `filing.alarms.under`): HOME never takes an
// outcome link, so the ticket under HOME moves to the outcome at the other end and the wait becomes a plain ticket link there.
//  - planWait reads the board and says what to write: the link, the move (or null), the board as it would be after the move, and a
//    problem when the wait cannot be written (a loop of outcomes judged on that board, or a move into a closed outcome). It writes nothing.
//  - applyMove makes the move: the parent in the tracker and on the board, the Done-when line of the other end's ticket, the line key
//    in the title swapped for that line's key, and a note on the ticket. A tracker that cannot set a parent fails; no outcome link follows.
// Used by the diagnosis (src/diagnose.mjs), a run that ends waiting (src/runner.mjs), a filed ticket's lifted links (src/child.mjs)
// and the conversion after a tracker move (src/old-links.mjs). With no HOME, planWait gives the link waitLink gives.
import { ringOf, ringText, waitLink } from './ring.mjs';
import { titleKeys, withKey } from './stage.mjs';
import { engineLine } from './filing-check.mjs';
import { ended } from './board-facts.mjs';

// The nit that moves, as { id, to, line, from }, when the wait from `waiter` on `blocker` has HOME at the end of its outcome link.
// plain: the two are known to belong together, so the link is the ticket link, whatever the nesting.
// Returns { link, move, after, problem }: `after` is the ticket list with the move made and the link added.
export function planWait(db, tickets, home, waiter, blocker, { parentJob = 'review', plain = false } = {}) {
  const byId = new Map(tickets.map(t => [t.id, t]));
  let link = plain ? { waiter, blocker } : waitLink(tickets, waiter, blocker), move = null, problem = null, after = tickets;
  if (home && (link.waiter === home || link.blocker === home) && link.waiter !== link.blocker && (waiter !== home && blocker !== home)) {
    const [nit, other] = link.waiter === home ? [waiter, byId.get(blocker)] : [blocker, byId.get(waiter)];
    // The outcome of the other end: its parent, or itself when it is the outcome.
    const head = other.job === parentJob || tickets.some(t => t.parent === other.id);
    const to = head ? other.id : other.parent;
    const line = head ? null : other.line ?? null;
    if (ended(byId.get(to))) problem = `${nit} sits under ${home}, but ${to}, the outcome it would move to, is closed`;
    else {
      move = { id: nit, to, from: byId.get(nit).parent ?? null, line: line ?? engineLine(db, to) };
      after = tickets.map(t => (t.id === nit ? { ...t, parent: to } : t));
      link = { waiter, blocker };
    }
  }
  // A link already on the board is judged again only when a move changes the board; then it is taken off first, as it is put on again.
  const has = (after.find(t => t.id === link.waiter)?.blockers ?? []).includes(link.blocker);
  if (!problem && (move || !has)) {
    const base = has ? after.map(t => (t.id === link.waiter ? { ...t, blockers: t.blockers.filter(x => x !== link.blocker) } : t)) : after;
    const ring = ringOf(base, link.waiter, link.blocker);
    if (ring) problem = ringText(ring);
  }
  if (problem) return { link, move: null, after: tickets, problem };
  return { link, move, after: after.map(t => (t.id === link.waiter ? { ...t, blockers: [...new Set([...(t.blockers ?? []), link.blocker])] } : t)), problem: null };
}

// Make a planned move. Returns the ticket as stored.
export async function applyMove(db, tracker, { id, to, from, line }, why = 'it needs a ticket of that outcome, or is needed by one') {
  const t = db.ticket(id);
  if (!t || t.parent === to) return t;
  if (!tracker?.setParent) throw new Error(`the tracker cannot move ${id} under ${to}`);
  await tracker.setParent(id, to);
  const key = line == null ? null : db.lines(to).find(l => l.line === line)?.key ?? null;
  const title = titleKeys(t.title).length || key ? withKey(t.title, key) : t.title;
  if (title !== t.title) await tracker.setTitle?.(id, title);
  db.upsertTicket({ id, source: t.source, parent: to, ...(t.outcome != null ? { outcome: to } : {}), line, title });
  db.addEntry({ ticket: id, kind: 'note', key: `moved-nit:${id}:${to}`, body: { text: `Moved from ${from ?? 'no outcome'} to ${to}${line == null ? '' : `, line ${line}`}: ${why}. It no longer sits under the fix outcome, which never takes an outcome link.` } });
  return db.ticket(id);
}
