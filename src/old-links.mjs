// Turn each open link between tickets of two outcomes into one link between the outcomes (owner, 2026-12-20): such links were made
// before the doors refused them (src/ring.mjs crossingOf). A one-time step that a second run finds nothing to do for.
// planCrossingFix reads a ticket list and says what to change; applyCrossingFix makes those changes through the engine's own blockers
// route, so the tracker and the board are written together and the route's loop checks run again.
import { crossingOf, ringOf, ringText } from './ring.mjs';

const settled = t => !t || ['done', 'stopped'].includes(t.stage);

// { conversions: [{ waiter, blocker, links: [{ waiter, blocker }], newlyWait }], skipped: [{ waiter, blocker, links, why }] }.
// Each conversion is one outcome link (`waiter` waits on `blocker`) and the ticket links it replaces. A link to or from finished or
// cancelled work is left alone; a conversion whose outcome link would make outcomes wait in a loop is skipped and listed.
// `had` marks an outcome link that was already there. newlyWait lists the open tickets under the waiting outcome that had no link of
// their own to the other outcome; none when the outcome link was already there, since they waited already.
export function planCrossingFix(tickets) {
  const byId = new Map(tickets.map(t => [t.id, t]));
  const groups = new Map();
  for (const t of tickets) for (const b of settled(t) ? [] : t.blockers ?? []) {
    const link = settled(byId.get(b)) ? null : crossingOf(tickets, t.id, b);
    if (!link || settled(byId.get(link.waiter)) || settled(byId.get(link.blocker))) continue;
    const k = `${link.waiter}\0${link.blocker}`;
    if (!groups.has(k)) groups.set(k, { ...link, links: [] });
    groups.get(k).links.push({ waiter: t.id, blocker: b });
  }
  const kids = new Map();
  for (const t of tickets) if (t.parent) kids.set(t.parent, [...(kids.get(t.parent) ?? []), t]);
  const under = id => (kids.get(id) ?? []).flatMap(k => [k, ...under(k.id)]);
  let all = tickets;
  const conversions = [], skipped = [];
  for (const g of groups.values()) {
    const gone = new Set(g.links.map(l => `${l.waiter}\0${l.blocker}`));
    const without = all.map(t => ({ ...t, blockers: (t.blockers ?? []).filter(b => !gone.has(`${t.id}\0${b}`)) }));
    const has = (without.find(t => t.id === g.waiter).blockers ?? []).includes(g.blocker);
    const ring = has ? null : ringOf(without, g.waiter, g.blocker);
    if (ring) { skipped.push({ ...g, why: ringText(ring) }); continue; }
    all = without.map(t => (t.id === g.waiter && !has ? { ...t, blockers: [...t.blockers, g.blocker] } : t));
    const linked = new Set(g.links.map(l => l.waiter));
    const newlyWait = has ? [] : under(g.waiter).filter(t => !settled(t) && !linked.has(t.id)).map(t => t.id);
    conversions.push({ ...g, ...(has && { had: true }), newlyWait });
  }
  return { conversions, skipped };
}

// Counts and ids only, for the report: links converted, outcome links made, tickets that newly wait, and the skipped loops.
export function crossingReport({ conversions, skipped }) {
  const waits = [...new Set(conversions.flatMap(c => c.newlyWait))];
  return {
    linksConverted: conversions.reduce((n, c) => n + c.links.length, 0),
    outcomeLinks: conversions.filter(c => !c.had).length,
    newlyWait: waits.length,
    skipped: skipped.length,
    lines: [
      ...conversions.map(c => `${c.waiter} waits on ${c.blocker}: replaces ${c.links.map(l => `${l.waiter}->${l.blocker}`).join(', ')}; newly wait: ${c.newlyWait.length}`),
      ...skipped.map(s => `skipped ${s.waiter} waits on ${s.blocker} (${s.links.map(l => `${l.waiter}->${l.blocker}`).join(', ')}): ${s.why}`),
    ],
  };
}

// Make the changes through `put(id, { add, remove })`, the engine's PUT /api/tickets/:id/blockers. The outcome link goes on first and
// the ticket links come off only once it holds, so a refused outcome link leaves the board as it was. Returns the conversions that
// failed, each with the route's answer.
export async function applyCrossingFix({ conversions }, put) {
  const failed = [];
  for (const c of conversions) {
    try {
      if (!c.had) await put(c.waiter, { add: [c.blocker] });
      for (const l of c.links) await put(l.waiter, { remove: [l.blocker] });
    } catch (e) { failed.push({ waiter: c.waiter, blocker: c.blocker, error: String(e.message ?? e) }); }
  }
  return failed;
}
