// The board's facts, one test each: is a ticket a gate, has it ended, is it an outcome, is it an open outcome, may a child go under
// it, and does it still hold a ticket that waits on it. Every place that files, places, starts, blocks or closes a ticket reads these,
// so two paths never judge one ticket two ways (tests/board-combinations.test.mjs runs every path on every board state).
//
// Written differences, each with its reason:
//  - src/router.mjs reads the derived stage alone (settled: done or stopped). The stage is computed from the intent (src/stage.mjs
//    stageOf: closed is done, cancelled is stopped), so on a refreshed ticket it says the same as ended; the router reads only rows the
//    database refreshed.
//  - A blocker holds while it is not done and not cancelled (holdsAsBlocker). A blocker that failed or gave up (stopped, intent open)
//    has ended, but it still holds: its work is not done, so the waiting ticket must not start; src/unstick.mjs asks the owner once.
//  - A closed outcome still takes a child (childRefusal): the picks open a done outcome again before they file under it (src/filing.mjs
//    picksHolder), and a fix of a closed outcome's proof line belongs to that outcome. A closed work ticket takes none, except a revert,
//    which undoes a fix where the fix sits. Here, and where the picks go, an outcome is one with its own review (hasReview): a closed
//    work ticket at the top that holds children has no review to open again, so nothing would ever judge what is filed under it.
//  - src/filing.mjs candidatesFor and src/steps.mjs laterHead also take a nested work ticket with work children as a head: they look for
//    a group to extend or wait on, and the board groups work by its parent (src/router.mjs outcomeKey), whatever the parent's job.

import { CLOSED_TICKET, ticketOver } from './stage.mjs';
export const isGate = t => t?.kind === 'gate';

// Ended: see ticketOver (src/stage.mjs).
export const ended = ticketOver;

// An outcome: no gate, and a parent job (a review), or a ticket with no parent that holds work children.
export const isOutcome = (db, t, parentJob = 'review') => !!t && !isGate(t) && (t.job === parentJob || (!t.parent && db.children(t.id).some(c => !isGate(c))));

// An outcome with its own review: no gate, and the parent job.
export const hasReview = (t, parentJob = 'review') => !!t && !isGate(t) && t.job === parentJob;

// The one test of an open outcome.
export const isOpenOutcome = (db, t, parentJob = 'review') => isOutcome(db, t, parentJob) && !ended(t);

// A blocker that still holds the ticket that waits on it: one the board knows that is not done and not cancelled.
export const holdsAsBlocker = t => !!t && t.stage !== 'done' && !CLOSED_TICKET.includes(t.intent);

// Why a child may not go under `place`, or null. A question (gate) is never work's parent, and a closed ticket that is no outcome takes
// no work: the child would sit in a group with no head and hold back every new filing of its work stream. kind: the child's kind (a
// gate goes anywhere); closedOk: the caller's reason a closed work ticket takes it (a revert). An unknown place is the caller's to judge.
export function childRefusal(db, place, { kind = null, parentJob = 'review', closedOk = null } = {}) {
  const at = place ? db.ticket(place) : null;
  if (!at || kind === 'gate') return null;
  if (isGate(at)) return `${place} is a question, not work, so a child under it has no outcome above it`;
  if (!closedOk && ended(at) && !hasReview(at, parentJob)) return `${place} is closed and is no outcome, so a child under it has no open outcome above it`;
  return null;
}

// A fault fix that is merged and held by the running engine holds nothing: its broken ticket is free (src/fault-watch.mjs sets the flag
// when the engine first holds the fix). The one test of it: the router, the planner and the card read holds through it.
// With a planner context it reads all the flags once (`ctx.free`), never one read for each blocker.
export const faultFree = (db, id, ctx = null) => {
  if (!ctx) return db.kv(`faultfree:${id}`) === '1';
  ctx.free ??= new Set([...db.kvPrefixed('faultfree:')].filter(([, v]) => v === '1').map(([k]) => k.slice('faultfree:'.length)));
  return ctx.free.has(id);
};

// A fault fix that ended at its merge before the running engine holds it: its broken ticket still waits (the flag is '0' from the merge
// until src/fault-watch.mjs sets it to '1').
export const faultUnheld = (db, id, ctx = null) => {
  if (!ctx) return db.kv(`faultfree:${id}`) === '0';
  ctx.unheld ??= new Set([...db.kvPrefixed('faultfree:')].filter(([, v]) => v === '0').map(([k]) => k.slice('faultfree:'.length)));
  return ctx.unheld.has(id);
};

// Urgent: the ticket's own priority, or that of an outcome above it.
export const urgentTicket = (db, t) => {
  for (let x = t, n = 0; x && n < 20; x = db.ticket(x.parent ?? x.outcome), n++) { if (x.priority === 1) return true; if (!(x.parent ?? x.outcome) || (x.parent ?? x.outcome) === x.id) break; }
  return false;
};
