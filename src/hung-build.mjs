// A build whose own ticket gains a sub-ticket (live, 2026-12-23: four audit tickets filed their fixes with their own ticket as the
// parent). The tracker adapter reads a ticket with a child as an outcome, so its job changed from build to review under the running
// build, the build was cancelled and the ticket was left "not fully filed". A ticket that sits under an outcome and has run as a build
// stays that build: its job is read here from the stored ticket and its runs, never from the child it gained, and each sub-outcome it
// holds moves to the round, the outcome above it.
import { isGate, isOutcome } from './board-facts.mjs';
import { SIDE_JOBS } from './router.mjs';

// The job a ticket goes on with, or null when it is no build under an outcome. t: the incoming ticket data; prior: the stored ticket.
export function buildJobOf(db, t, prior, { parentJob = 'review', runbooks = {} } = {}) {
  if (!prior || t.job !== parentJob || isGate(prior)) return null;
  const up = prior.parent ? db.ticket(prior.parent) : null;
  if (!up || !isOutcome(db, up, parentJob)) return null;
  if (prior.job && prior.job !== parentJob) return prior.job;
  // Already changed under its build: the job of the build it ran is the one it goes on with.
  return db.runsOf(prior.id).find(r => r.job !== parentJob && !SIDE_JOBS.has(r.job) && runbooks[r.job])?.job ?? null;
}

// Move each sub-outcome of the ticket to the round and say so on the ticket, once. Returns the ids moved.
export async function mendHung(db, tracker, id, parentJob = 'review') {
  const t = db.ticket(id), round = t?.parent;
  const held = round ? db.children(id).filter(c => !isGate(c) && c.job === parentJob) : [];
  if (!held.length) return [];
  if (!tracker?.setParent) throw new Error(`the tracker cannot move ${held.map(c => c.id).join(', ')} under ${round}`);
  for (const c of held) {
    await tracker.setParent(c.id, round);
    db.upsertTicket({ id: c.id, source: c.source, parent: round, ...(c.outcome != null ? { outcome: round } : {}) });
  }
  const ids = held.map(c => c.id).join(', ');
  db.addEntry({ ticket: id, kind: 'note', key: `hung-build:${id}:${ids}`, body: { text: `Its fixes are filed: ${ids} moved to ${round}, the outcome above this ticket. This ticket goes on as a build.` } });
  return held.map(c => c.id);
}
