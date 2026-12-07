// The readiness check and the lane slot split. Plain code, no agent.

// A ticket is ready when its stage allows work, every blocker is done, and no question waits for an answer.
export function isReady(db, t) {
  if (!['new', 'ready'].includes(t.stage)) return false;
  if (!t.job) return false;
  for (const b of t.blockers ?? []) if (db.ticket(b)?.stage !== 'done') return false;
  return openQuestion(db, t.id) === null;
}

export function openQuestion(db, ticketId) {
  const qs = db.entries(ticketId, 'question');
  if (!qs.length) return null;
  const last = qs.at(-1);
  const answered = db.entries(ticketId, 'answer').some(a => a.round === last.round);
  return answered ? null : last;
}

// The lane of a ticket: a lane that names its job or outcome wins over a catch-all lane; then lane rank.
const specific = l => (l.jobs?.length ? 2 : 0) + (l.outcomes?.length ? 1 : 0);
export function laneFor(lanes, t) {
  return [...lanes].sort((a, b) => specific(b) - specific(a) || b.rank - a.rank).find(l =>
    (!l.outcomes?.length || l.outcomes.includes(t.outcome)) && (!l.jobs?.length || l.jobs.includes(t.job)))?.id ?? null;
}

// A blocker borrows the rank of the work it holds up, through any chain of blockers.
// holds counts the open work it holds up: at equal rank, the blocker that frees more work goes first.
export function borrowedRanks(db, tickets, lanes) {
  const laneRank = Object.fromEntries(lanes.map(l => [l.id, l.rank]));
  const all = db.tickets();
  const byId = Object.fromEntries(all.map(t => [t.id, t]));
  const heldBy = {};
  for (const t of all) for (const b of t.blockers ?? []) (heldBy[b] ??= []).push(t.id);
  const memo = {};
  const lift = (id, seen = new Set()) => {
    if (id in memo) return memo[id];
    if (seen.has(id)) return { rank: -Infinity, laneRank: -Infinity, holds: 0 };
    seen.add(id);
    const t = byId[id];
    let best = { rank: t?.rank ?? 0, laneRank: laneRank[laneFor(lanes, t ?? {})] ?? -Infinity, holds: 0 };
    for (const h of heldBy[id] ?? []) {
      if (byId[h]?.stage === 'done') continue;
      const up = lift(h, seen);
      best = { rank: Math.max(best.rank, up.rank), laneRank: Math.max(best.laneRank, up.laneRank), holds: best.holds + 1 + up.holds };
    }
    return (memo[id] = best);
  };
  return Object.fromEntries(tickets.map(t => [t.id, lift(t.id)]));
}

// Pick the next tickets to start.
// Rule: a lane below its minimum gets a slot first; then the highest-ranked lane below its maximum.
// A lane's rank rises to the highest lane rank its ready tickets borrow.
export function plan(db, lanes, totalSlots) {
  const running = db.runs(`state='running'`);
  const used = {};
  for (const r of running) used[r.lane] = (used[r.lane] ?? 0) + 1;
  let free = totalSlots - running.length;
  const ready = db.tickets().filter(t => isReady(db, t));
  const lifted = borrowedRanks(db, ready, lanes);
  const queue = {};
  for (const t of ready) {
    const lane = laneFor(lanes, t);
    if (lane) (queue[lane] ??= []).push(t);
  }
  for (const q of Object.values(queue)) q.sort((a, b) => lifted[b.id].rank - lifted[a.id].rank || lifted[b.id].holds - lifted[a.id].holds || a.id.localeCompare(b.id));
  const eff = l => Math.max(l.rank, ...(queue[l.id] ?? []).map(t => lifted[t.id].laneRank));
  const picks = [];
  while (free > 0) {
    const open = lanes.filter(l => queue[l.id]?.length && (used[l.id] ?? 0) < l.max);
    if (!open.length) break;
    const under = open.filter(l => (used[l.id] ?? 0) < l.min);
    const pool = under.length ? under : open;
    // Equal lanes: the lane whose next ticket ranks higher, then frees more work, goes first.
    const head = l => lifted[queue[l.id][0].id];
    const lane = pool.sort((a, b) => eff(b) - eff(a) || head(b).rank - head(a).rank || head(b).holds - head(a).holds || a.id.localeCompare(b.id))[0];
    picks.push({ ticket: queue[lane.id].shift(), lane: lane.id });
    used[lane.id] = (used[lane.id] ?? 0) + 1;
    free--;
  }
  return picks;
}
