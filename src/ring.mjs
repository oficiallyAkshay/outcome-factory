import { CLOSED_STAGE } from './stage.mjs';
// Rings of outcomes: a link that would make outcomes wait on each other. A leaf, so the router, the API and child filing can all use it.
// Finished and cancelled tickets hold nothing (the router's settled).
const settled = t => CLOSED_STAGE.includes(t.stage);

// The outcomes that would wait on each other if `waiter` were blocked by `blocker`, as { outcomes, path }, or null. Links are
// between tickets, but a wait holds whole outcomes (owner, 2026-12-18: an outcome blocked by a second one, while a ticket under the
// second waited on a ticket under the first, could never finish): a ticket waits for its children, and for every blocker of itself
// and of the outcomes above it (one inside that outcome excepted, as holdReason does). The new link rings when its blocker already
// waits, so counted, for the waiter or anything under it. Finished and cancelled tickets hold nothing and are passed over.
export const ringOf = (tickets, waiter, blocker) => ringIn(boardOf(tickets), waiter, blocker);

// What every ring and crossing search of one board reads, built once: a search of all its links asks it for each link. It is kept for
// the store's own list (src/db.mjs tickets): that list and its rows are frozen, and a write to the tickets table, from this process or
// another, makes the store hand out a new list, so an index is never older than its list. Any other list is indexed for each call.
const boards = new WeakMap();
function boardOf(tickets) {
  if (!Object.isFrozen(tickets)) return indexed(tickets);
  return boards.get(tickets) ?? boards.set(tickets, indexed(tickets)).get(tickets);
}
function indexed(tickets) {
  const byId = new Map(tickets.map(t => [t.id, t])), kids = new Map(), above = new Map();
  for (const t of tickets) if (t.parent) kids.has(t.parent) ? kids.get(t.parent).push(t.id) : kids.set(t.parent, [t.id]);
  const live = id => byId.has(id) && !settled(byId.get(id));
  const ups = id => {
    if (!above.has(id)) { const out = []; for (let x = byId.get(id); x && !out.includes(x.id) && out.length < 50; x = byId.get(x.parent)) out.push(x.id); above.set(id, out); }
    return above.get(id);
  };
  // A link between tickets of two outcomes is read as a link between the outcomes (src/router.mjs blockHold): everything under the
  // waiting outcome waits on the blocker, so the outcome waits on each ticket of another outcome a ticket under it is linked to.
  const top = id => ups(id).at(-1);
  let across = null; // outcome -> the [ticket, blocker] links that leave it
  const crossing = r => {
    if (!across) {
      across = new Map();
      for (const t of tickets) {
        const from = top(t.id);
        if (t.id === from || !live(t.id)) continue;
        for (const b of t.blockers ?? []) if (byId.get(b)?.parent && top(b) !== from) across.has(from) ? across.get(from).push([t.id, b]) : across.set(from, [[t.id, b]]);
      }
    }
    return across.get(r) ?? [];
  };
  return { byId, kids, live, ups, top, crossing };
}

// ringOf on a board already read. `cut`: the link itself is on the board, and is read as if it were not.
function ringIn({ byId, kids, live, ups, top, crossing }, waiter, blocker, cut = false) {
  const under = (id, a) => ups(id).includes(a), gone = (a, b) => cut && a === waiter && b === blocker;
  if (!live(waiter) || !live(blocker) || under(blocker, waiter)) return null;
  const to = top(waiter) === top(blocker) ? waiter : top(waiter);
  const waits = id => [...(kids.get(id) ?? []), ...ups(id).flatMap(a => (byId.get(a).blockers ?? []).filter(b => !under(b, a) && !gone(a, b))), ...crossing(top(id)).filter(([a, b]) => !gone(a, b)).map(([, b]) => b)].filter(live);
  const prev = new Map([[blocker, null]]);
  for (const q = [blocker]; q.length;) {
    const v = q.shift();
    if (under(v, to)) {
      const path = [];
      for (let x = v; x !== null; x = prev.get(x)) path.unshift(x);
      const outcomes = [...new Set([waiter, ...path].map(id => (kids.has(id) ? id : byId.get(id).parent ?? id)))];
      return { outcomes, path: [waiter, ...path] };
    }
    for (const b of waits(v)) if (!prev.has(b)) { prev.set(b, v); q.push(b); }
  }
  return null;
}
export const ringText = ({ outcomes: o }) => (o.length === 1 ? `${o[0]} would wait on itself`
  : `${o.slice(0, -1).join(', ')} and ${o.at(-1)} would wait on each other`);

// The ring a link already on the board closes, or null: the link is read as if it were not there.
export const ringThrough = (tickets, waiter, blocker) => ringIn(boardOf(tickets), waiter, blocker, true);

// The first link of the board that closes a ring of outcomes, as { waiter, blocker, outcomes, path }, or null.
export function firstRing(tickets) {
  const board = boardOf(tickets);
  for (const t of tickets) for (const b of board.live(t.id) ? t.blockers ?? [] : []) {
    if (!board.live(b)) continue;
    const ring = ringIn(board, t.id, b, true);
    if (ring) return { waiter: t.id, blocker: b, ...ring };
  }
  return null;
}

// A link whose two tickets sit under different outcomes: the graph draws it card to card, as if the whole outcome
// waited. Returns the outcome link to use in its place, as { waiter, blocker }: the nearest two tickets above the two ends that share
// a parent. null when the link may stand: the two share a parent (one outcome, or both under none), both are outcomes (an outcome
// link), one end sits under no outcome, or one end is inside the other (the loop checks judge that). An outcome is a ticket with
// tickets under it, or one isOutcome names (a new head has none yet).
export function crossingOf(tickets, waiter, blocker, isOutcome = () => false) {
  const { byId, kids } = boardOf(tickets);
  const head = t => kids.has(t.id) || /^\s*parent:/i.test(t.title ?? '') || isOutcome(t);
  const up = id => { const out = []; for (let x = byId.get(id); x && !out.includes(x) && out.length < 50; x = byId.get(x.parent)) out.push(x); return out; };
  const w = up(waiter), b = up(blocker), [wt, bt] = [w[0], b[0]];
  if (!wt || !bt || (wt.parent ?? null) === (bt.parent ?? null) || (head(wt) && head(bt))) return null;
  if ((!wt.parent && !head(wt)) || (!bt.parent && !head(bt)) || w.includes(bt) || b.includes(wt)) return null;
  for (const a of w) { const m = b.find(x => (x.parent ?? null) === (a.parent ?? null)); if (m) return { waiter: a.id, blocker: m.id }; }
  return null;
}
// What a refusal tells the writer of a crossing link. The fix outcome (`home`, config filing.alarms.under) never takes an outcome link
//: a ticket that needs a nit of another outcome has the nit put in its own outcome.
export const crossingAdvice = (link, home = null) => (home && (link.waiter === home || link.blocker === home)
  ? `${home} holds the small fixes and never takes an outcome link: put the ticket in the outcome that needs it`
  : `link the outcomes instead, ${link.waiter} waits on ${link.blocker}`);
export const crossingText = (waiter, blocker, link, home = null) => `${waiter} and ${blocker} sit under different outcomes: ${crossingAdvice(link, home)}`;
// An outcome link that has `home` at an end, as { waiter, blocker }, or null: the crossing link crossingOf names when it has `home`
// at an end, or a link between `home` itself and an outcome, or a ticket of one, that is not under it.
export function homeLink(tickets, waiter, blocker, home) {
  if (!home) return null;
  const link = crossingOf(tickets, waiter, blocker);
  if (link) return link.waiter === home || link.blocker === home ? link : null;
  if (waiter !== home && blocker !== home) return null;
  const byId = new Map(tickets.map(t => [t.id, t])), other = byId.get(waiter === home ? blocker : waiter);
  for (let x = other, n = 0; x && n < 50; x = byId.get(x.parent), n++) if (x.id === home) return null;
  const head = other && (other.parent || other.job === 'review' || tickets.some(t => t.parent === other.id));
  return head ? { waiter, blocker } : null;
}
// The link a writer of the engine puts on when `waiter` needs `blocker`: inside one outcome the ticket link, as
// { waiter, blocker }; when the two sit under different outcomes, the outcome link crossingOf names, so the whole outcome waits.
// src/wait-link.mjs planWait is the writers' one door: it moves a nit out of the fix outcome first.
export const waitLink = (tickets, waiter, blocker) => crossingOf(tickets, waiter, blocker) ?? { waiter, blocker };
