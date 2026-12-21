// Rings of outcomes: a link that would make outcomes wait on each other. A leaf, so the router, the API and child filing can all use it.
// Finished and cancelled tickets hold nothing (the router's settled).
const settled = t => ['done', 'stopped'].includes(t.stage);

// The outcomes that would wait on each other if `waiter` were blocked by `blocker`, as { outcomes, path }, or null. Links are
// between tickets, but a wait holds whole outcomes (owner, 2026-12-18: an outcome blocked by a second one, while a ticket under the
// second waited on a ticket under the first, could never finish): a ticket waits for its children, and for every blocker of itself
// and of the outcomes above it (one inside that outcome excepted, as holdReason does). The new link rings when its blocker already
// waits, so counted, for the waiter or anything under it. Finished and cancelled tickets hold nothing and are passed over.
export function ringOf(tickets, waiter, blocker) {
  const byId = new Map(tickets.map(t => [t.id, t])), kids = new Map();
  for (const t of tickets) if (t.parent) kids.set(t.parent, [...(kids.get(t.parent) ?? []), t.id]);
  const live = id => byId.has(id) && !settled(byId.get(id));
  const ups = id => { const out = []; for (let x = byId.get(id); x && !out.includes(x.id) && out.length < 50; x = byId.get(x.parent)) out.push(x.id); return out; };
  const under = (id, a) => ups(id).includes(a);
  // A link between tickets of two outcomes is read as a link between the outcomes (src/router.mjs blockHold): everything under the
  // waiting outcome waits on the blocker, so the outcome waits on each ticket of another outcome a ticket under it is linked to.
  const top = id => ups(id).at(-1);
  const across = new Map();
  const crossing = r => {
    if (!across.has(r)) across.set(r, [...new Set(tickets.filter(t => t.id !== r && live(t.id) && top(t.id) === r).flatMap(t => (t.blockers ?? []).filter(b => byId.get(b)?.parent && top(b) !== r)))]);
    return across.get(r);
  };
  if (!live(waiter) || !live(blocker) || under(blocker, waiter)) return null;
  const to = top(waiter) === top(blocker) ? waiter : top(waiter);
  const waits = id => [...(kids.get(id) ?? []), ...ups(id).flatMap(a => (byId.get(a).blockers ?? []).filter(b => !under(b, a))), ...crossing(top(id))].filter(live);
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

// The first link of the board that closes a ring of outcomes, as { waiter, blocker, outcomes, path }, or null.
export function firstRing(tickets) {
  const open = new Set(tickets.filter(t => !settled(t)).map(t => t.id));
  for (const t of tickets) for (const b of open.has(t.id) ? t.blockers ?? [] : []) {
    if (!open.has(b)) continue;
    const ring = ringOf(tickets.map(x => (x.id === t.id ? { ...x, blockers: x.blockers.filter(y => y !== b) } : x)), t.id, b);
    if (ring) return { waiter: t.id, blocker: b, ...ring };
  }
  return null;
}

// A link whose two tickets sit under different outcomes (owner, 2026-12-20): the graph draws it card to card, as if the whole outcome
// waited. Returns the outcome link to use in its place, as { waiter, blocker }: the nearest two tickets above the two ends that share
// a parent. null when the link may stand: the two share a parent (one outcome, or both under none), both are outcomes (an outcome
// link), one end sits under no outcome, or one end is inside the other (the loop checks judge that). An outcome is a ticket with
// tickets under it, or one isOutcome names (a new head has none yet).
export function crossingOf(tickets, waiter, blocker, isOutcome = () => false) {
  const byId = new Map(tickets.map(t => [t.id, t])), kids = new Set(tickets.map(t => t.parent).filter(Boolean));
  const head = t => kids.has(t.id) || /^\s*parent:/i.test(t.title ?? '') || isOutcome(t);
  const up = id => { const out = []; for (let x = byId.get(id); x && !out.includes(x) && out.length < 50; x = byId.get(x.parent)) out.push(x); return out; };
  const w = up(waiter), b = up(blocker), [wt, bt] = [w[0], b[0]];
  if (!wt || !bt || (wt.parent ?? null) === (bt.parent ?? null) || (head(wt) && head(bt))) return null;
  if ((!wt.parent && !head(wt)) || (!bt.parent && !head(bt)) || w.includes(bt) || b.includes(wt)) return null;
  for (const a of w) { const m = b.find(x => (x.parent ?? null) === (a.parent ?? null)); if (m) return { waiter: a.id, blocker: m.id }; }
  return null;
}
// What a refusal tells the writer of a crossing link. The fix outcome (`home`, config filing.alarms.under) never takes an outcome link
// (owner, 2026-12-21): a ticket that needs a nit of another outcome has the nit put in its own outcome.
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
// The link a writer of the engine puts on when `waiter` needs `blocker` (owner, 2026-12-20): inside one outcome the ticket link, as
// { waiter, blocker }; when the two sit under different outcomes, the outcome link crossingOf names, so the whole outcome waits.
// src/wait-link.mjs planWait is the writers' one door: it moves a nit out of the fix outcome first.
export const waitLink = (tickets, waiter, blocker) => crossingOf(tickets, waiter, blocker) ?? { waiter, blocker };
