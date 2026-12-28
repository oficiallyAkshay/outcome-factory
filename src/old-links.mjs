// Turn each open link between tickets of two outcomes into one link between the outcomes: such links were made
// before the doors refused them (src/ring.mjs crossingOf), or made by a tracker move to another parent (fixCrossings, run by the
// controller after such a move). A second run finds nothing to do.
// planCrossingFix reads a ticket list and says what to change; applyCrossingFix makes those changes through the engine's own blockers
// route, so the tracker and the board are written together and the route's loop checks run again.
// A link with the fix outcome (`home`, config filing.alarms.under) at an end of its outcome link is never turned into an outcome link
//: moveNits moves the ticket under it to the other outcome (src/wait-link.mjs), and the ticket link stays there.
import { crossingOf, crossingText, crossingAdvice, homeLink, ringOf, ringText } from './ring.mjs';
import { httpError } from './http-error.mjs';
import { planWait, applyMove } from './wait-link.mjs';
import { CLOSED_STAGE } from './stage.mjs';

const settled = t => !t || CLOSED_STAGE.includes(t.stage);

// { conversions: [{ waiter, blocker, links: [{ waiter, blocker }], newlyWait }], skipped: [{ waiter, blocker, links, why }] }.
// Each conversion is one outcome link (`waiter` waits on `blocker`) and the ticket links it replaces. A link to or from finished or
// cancelled work is left alone; a conversion whose outcome link would make outcomes wait in a loop is skipped and listed.
// `had` marks an outcome link that was already there. newlyWait lists the open tickets under the waiting outcome that had no link of
// their own to the other outcome; none when the outcome link was already there, since they waited already.
export function planCrossingFix(tickets, home = null) {
  const byId = new Map(tickets.map(t => [t.id, t]));
  const groups = new Map();
  for (const t of tickets) for (const b of settled(t) ? [] : t.blockers ?? []) {
    const link = settled(byId.get(b)) ? null : crossingOf(tickets, t.id, b);
    if (!link || settled(byId.get(link.waiter)) || settled(byId.get(link.blocker)) || (home && (link.waiter === home || link.blocker === home))) continue;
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

// Each open link between tickets of two outcomes that has `home` at an end of its outcome link: the ticket under `home` moves to the
// other end's outcome. A move that would loop, or that the tracker cannot make, is not made: the link stays and the ticket says why.
// Returns { moved, skipped, failed } (the same shape as the outcome-link conversion's failures).
export async function moveNits(db, tracker, home, parentJob) {
  const out = { moved: 0, skipped: 0, failed: [] };
  if (!home) return out;
  for (const t of db.tickets()) for (const b of settled(t) ? [] : t.blockers ?? []) {
    const all = db.tickets(), cur = db.ticket(t.id), other = db.ticket(b);
    if (settled(cur) || settled(other) || !(cur.blockers ?? []).includes(b)) continue;
    const link = crossingOf(all, t.id, b);
    if (!link || (link.waiter !== home && link.blocker !== home)) continue;
    const p = planWait(db, all, home, t.id, b, { parentJob });
    if (p.problem || !p.move) {
      out.skipped++;
      db.addEntry({ ticket: t.id, kind: 'finding', key: `crossing-ring:${t.id}:${b}`, body: { error: `${t.id} waits on ${b}, which now sit under different outcomes, and the link stays: ${p.problem ?? `${home} never takes an outcome link, and no ticket of it can move`}.` } });
      continue;
    }
    try { await applyMove(db, tracker, p.move, `${t.id} waits on ${b}`); out.moved++; }
    catch (e) { out.failed.push({ waiter: t.id, blocker: b, error: String(e.message ?? e) }); }
  }
  return out;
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

// The blockers route (PUT /api/tickets/:id/blockers) and the engine's own conversion after a move write through this: { add, remove }
// on one ticket. The tracker that owns the ticket writes the relation (a repeat changes nothing); a link that makes a loop, of tickets
// or of outcomes, or that crosses two outcomes, or that is an outcome link with the fix outcome at an end, is refused before anything
// is written.
export async function setBlockers(db, tracker, id, { add = [], remove = [] }, home = null, { waitMs = null, log = () => {} } = {}) {
  const t = db.ticket(id);
  if (!t) throw httpError(404, 'no ticket');
  const reaches = (from, to, seen = new Set()) => from === to || (!seen.has(from) && (seen.add(from), (db.ticket(from)?.blockers ?? []).some(x => reaches(x, to, seen))));
  for (const x of add) {
    if (!db.ticket(x)) throw httpError(400, `no ticket ${x}`, { code: 'no_blocker' });
    if (x === t.id || reaches(x, t.id)) throw httpError(400, `${x} already waits on ${t.id}: that would make a loop`, { code: 'cycle' });
  }
  // A link that makes outcomes wait on each other through their tickets is refused too, each added link counted with the ones before it.
  let all = db.tickets().map(x => (x.id === t.id ? { ...x, blockers: (x.blockers ?? []).filter(b => !remove.includes(b)) } : x));
  for (const x of add) {
    const ring = ringOf(all, t.id, x);
    if (ring) throw httpError(400, `${t.id} cannot wait on ${x}: ${ringText(ring)}`, { code: 'cycle' });
    // A link between tickets of two outcomes is refused: the outcomes link instead (src/ring.mjs crossingOf).
    const link = crossingOf(all, t.id, x);
    if (link) throw httpError(400, crossingText(t.id, x, link, home), { code: 'crossing', details: { link } });
    // The fix outcome never takes an outcome link, either way: the ticket goes in the outcome that needs it.
    const homed = homeLink(all, t.id, x, home);
    if (homed) throw httpError(400, `${t.id} cannot wait on ${x}: ${crossingAdvice(homed, home)}`, { code: 'crossing', details: { link: homed } });
    all = all.map(y => (y.id === t.id ? { ...y, blockers: [...y.blockers, x] } : y));
  }
  const write = async () => { for (const x of add) await tracker?.block?.(x, t.id); for (const x of remove) await tracker?.unblock?.(x, t.id); };
  const cur = db.ticket(t.id), before = cur.blockers ?? [];
  const save = () => db.upsertTicket({ id: cur.id, source: cur.source, blockers: [...new Set([...before, ...add])].filter(x => !remove.includes(x)) }, { by: 'engine' });
  if (waitMs === null) {
    try { await write(); } catch (e) { throw httpError(502, `the tracker did not take it: ${String(e.message ?? e).slice(0, 160)}`); }
    save();
    return db.ticket(t.id);
  }
  // A window save: the links are saved here first and confirmed at once. The tracker write is board work and never holds the confirmation
  // past waitMs; a tracker that refuses puts the old links back, whether it answers inside the wait or after it.
  save();
  const undo = () => db.upsertTicket({ id: cur.id, source: cur.source, blockers: before }, { by: 'engine' });
  const pending = write();
  const first = await Promise.race([pending.then(() => null, e => ({ e })), new Promise(r => setTimeout(() => r(false), waitMs).unref())]);
  if (first === false) pending.catch(e => { undo(); db.wake(); log(`blockers of ${t.id} were refused by the tracker and put back: ${String(e.message ?? e).slice(0, 160)}`); });
  else if (first) { undo(); throw httpError(502, `the tracker did not take it: ${String(first.e.message ?? first.e).slice(0, 160)}`); }
  return db.ticket(t.id);
}

// After a tracker read moves a ticket to another parent, its open links that now cross two outcomes become outcome links, through
// setBlockers. A conversion that would loop is not applied: the ticket link stays (blockHold still holds the whole outcome) and a
// finding on the waiting ticket's card names the loop. Returns { converted, moved, skipped, failed } counts.
export async function fixCrossings(db, tracker, home = null, parentJob = undefined) {
  const nits = await moveNits(db, tracker, home, parentJob);
  const plan = planCrossingFix(db.tickets(), home);
  for (const s of plan.skipped) for (const l of s.links)
    db.addEntry({ ticket: l.waiter, kind: 'finding', key: `crossing-ring:${l.waiter}:${l.blocker}`, body: { error: `${l.waiter} waits on ${l.blocker}, which now sit under different outcomes, and the link stays: making it ${s.waiter} waits on ${s.blocker} would loop, ${s.why}.` } });
  const failed = await applyCrossingFix(plan, (id, body) => setBlockers(db, tracker, id, body));
  return { converted: plan.conversions.length - failed.length, moved: nits.moved, skipped: plan.skipped.length + nits.skipped, failed: [...nits.failed, ...failed] };
}
