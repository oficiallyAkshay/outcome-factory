// The readiness check and the lane slot split. Plain code, no agent.

// A ticket is ready when its stage allows work, every blocker is done, and no question waits for an answer.
// ctx (optional, from plan): byId, every ticket by id; asked, the ids with any question. Saves a query per ticket.
export function isReady(db, t, ctx) {
  if (!['new', 'ready'].includes(t.stage)) return false;
  if (!t.job) return false;
  for (const b of t.blockers ?? []) if ((ctx ? ctx.byId.get(b) : db.ticket(b))?.stage !== 'done') return false;
  // An outcome waits for its open children: its review runs once they have all settled (done or stopped).
  const kids = ctx ? ctx.kids.get(t.id) ?? [] : db.tickets('parent=?', t.id);
  if (kids.some(k => !['done', 'stopped'].includes(k.stage))) return false;
  if (ctx && !ctx.asked.has(t.id)) return true;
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
export function borrowedRanks(db, tickets, lanes, all = db.tickets()) {
  const laneRank = Object.fromEntries(lanes.map(l => [l.id, l.rank]));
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

// Blocker cycles among open tickets: each cycle is the list of its ticket ids. A cycle is reported, never followed.
export function blockerCycles(db) {
  const open = Object.fromEntries(db.tickets().filter(t => t.stage !== 'done').map(t => [t.id, t]));
  const edges = id => (open[id].blockers ?? []).filter(b => b in open);
  // Tarjan's strongly connected components, iterative so a long chain never overflows the stack.
  let n = 0;
  const index = {}, low = {}, on = new Set(), stack = [], out = [];
  for (const root of Object.keys(open)) {
    if (root in index) continue;
    const work = [[root, 0]];
    index[root] = low[root] = n++; stack.push(root); on.add(root);
    while (work.length) {
      const top = work.at(-1);
      const [v, i] = top;
      const es = edges(v);
      if (i < es.length) {
        top[1]++;
        const w = es[i];
        if (!(w in index)) { index[w] = low[w] = n++; stack.push(w); on.add(w); work.push([w, 0]); }
        else if (on.has(w)) low[v] = Math.min(low[v], index[w]);
        continue;
      }
      work.pop();
      if (work.length) { const u = work.at(-1)[0]; low[u] = Math.min(low[u], low[v]); }
      if (low[v] === index[v]) {
        const comp = [];
        let w;
        do { w = stack.pop(); on.delete(w); comp.push(w); } while (w !== v);
        if (comp.length > 1 || edges(v).includes(v)) out.push(comp.reverse());
      }
    }
  }
  return out;
}

// The path of a cycle through one ticket, read along its blockers: a → b → c → a.
function cyclePath(db, id, members) {
  const inCycle = new Set(members);
  const prev = { [id]: null };
  const q = [id];
  while (q.length) {
    const v = q.shift();
    for (const b of db.ticket(v)?.blockers ?? []) {
      if (!inCycle.has(b)) continue;
      if (b === id) { const path = [id]; for (let x = v; x !== id; x = prev[x]) path.splice(1, 0, x); return [...path, id]; }
      if (!(b in prev)) { prev[b] = v; q.push(b); }
    }
  }
  return [id, id];
}

// When a ticket last became ready: the latest of its own stage change, an answer, and a blocker finishing.
// A ticket with no history counts from its last write.
export function readySince(db, t) {
  let at = null;
  const later = x => { if (x != null && (at === null || x > at)) at = x; };
  for (const e of db.entries(t.id)) if (e.kind === 'stage' || e.kind === 'answer') later(e.at);
  for (const b of t.blockers ?? []) for (const e of db.entries(b, 'stage')) if (e.body.stage === 'done') later(e.at);
  return at ?? t.updated;
}

// Starvation aging: in a lane with aging { after, boost }, a ticket gains boost rank for each full `after` ms it stays ready.
export function agedBoost(db, lane, t) {
  const a = lane?.aging;
  if (!a?.after || !a.boost) return 0;
  return Math.max(0, Math.floor((db.now() - readySince(db, t)) / a.after)) * a.boost;
}

// A lane's cap for one outcome: outcomeMax is a number (every outcome) or a map of outcome to number.
export function outcomeCap(lane, outcome) {
  const m = lane?.outcomeMax;
  if (typeof m === 'number') return m;
  if (m && typeof m === 'object' && typeof m[outcome] === 'number') return m[outcome];
  return Infinity;
}

// Pick the next tickets to start.
// Rule: a lane below its minimum gets a slot first; then the highest-ranked lane below its maximum.
// A lane's rank rises to the highest lane rank its ready tickets borrow.
// Inside a lane, a ticket waits while its outcome is at the lane's outcome cap.
export function plan(db, lanes, totalSlots) {
  return planState(db, lanes, totalSlots).picks;
}

// The builds that should run now if nothing ran: every working build competes again with every ready ticket.
// A build that is not picked should stop. At a tie the build that already runs wins, so equal work never swaps.
// A build whose ticket the tracker closed still finishes its last steps and keeps its slot.
export function ideal(db, lanes, totalSlots) {
  return planState(db, lanes, totalSlots, { fresh: true }).picks;
}

function planState(db, lanes, totalSlots, { fresh = false } = {}) {
  // A run whose job only re-checks a wait (its wait step stays 'waiting' while it looks) does no work: it holds no slot.
  // Otherwise every tick that re-checks more waiting runs than there are slots leaves no slot for new work.
  const checking = new Set(db.raw.prepare(`SELECT DISTINCT s.run FROM steps s JOIN runs r ON r.id = s.run WHERE r.state = 'running' AND s.state = 'waiting'`).all().map(x => x.run));
  const working = db.runs(`state='running'`).filter(r => !checking.has(r.id));
  const running = fresh ? working.filter(r => db.ticket(r.ticket)?.stage === 'done') : working;
  const inc = new Set(fresh ? [...working, ...db.runs(`state='interrupted'`)].map(r => r.ticket).filter(id => ['new', 'ready', 'running', 'waiting'].includes(db.ticket(id)?.stage)) : []);
  const used = {}, usedO = {};
  const okey = (lane, outcome) => `${lane}\u0000${outcome}`;
  for (const r of running) {
    used[r.lane] = (used[r.lane] ?? 0) + 1;
    const k = okey(r.lane, db.ticket(r.ticket)?.outcome);
    usedO[k] = (usedO[k] ?? 0) + 1;
  }
  const usedBefore = { ...used }, usedOBefore = { ...usedO };
  let free = totalSlots - running.length;
  const all = db.tickets();
  const ctx = { byId: new Map(all.map(t => [t.id, t])), asked: new Set(db.raw.prepare(`SELECT DISTINCT ticket FROM entries WHERE kind='question'`).all().map(r => r.ticket)) };
  ctx.kids = new Map();
  for (const t of all) if (t.parent) { if (!ctx.kids.has(t.parent)) ctx.kids.set(t.parent, []); ctx.kids.get(t.parent).push(t); }
  // A ticket whose run is still open (a wait re-check, a resume) is never started twice.
  const open = new Set(db.raw.prepare(`SELECT DISTINCT ticket FROM runs WHERE state IN ('running','waiting','interrupted','cancelling')`).all().map(x => x.ticket));
  const ready = all.filter(t => inc.has(t.id) ? isReady(db, { ...t, stage: 'ready' }, ctx) : !open.has(t.id) && isReady(db, t, ctx));
  const lifted = borrowedRanks(db, ready, lanes, all);
  const byLane = Object.fromEntries(lanes.map(l => [l.id, l]));
  const queue = {};
  for (const t of ready) {
    const lane = laneFor(lanes, t);
    if (!lane) continue;
    lifted[t.id] = { ...lifted[t.id], rank: lifted[t.id].rank + agedBoost(db, byLane[lane], t) };
    (queue[lane] ??= []).push(t);
  }
  for (const q of Object.values(queue)) q.sort((a, b) => lifted[b.id].rank - lifted[a.id].rank || lifted[b.id].holds - lifted[a.id].holds || inc.has(b.id) - inc.has(a.id) || a.id.localeCompare(b.id));
  const eff = l => Math.max(l.rank, ...(queue[l.id] ?? []).map(t => lifted[t.id].laneRank));
  // The first ticket in a lane's queue whose outcome is under the lane's cap.
  const nextAt = l => (queue[l.id] ?? []).findIndex(t => (usedO[okey(l.id, t.outcome)] ?? 0) < outcomeCap(l, t.outcome));
  const picks = [];
  while (free > 0) {
    const open = lanes.filter(l => (used[l.id] ?? 0) < l.max && nextAt(l) >= 0);
    if (!open.length) break;
    const under = open.filter(l => (used[l.id] ?? 0) < l.min);
    const pool = under.length ? under : open;
    // Equal lanes: the lane whose next ticket ranks higher, then frees more work, goes first.
    const head = l => lifted[queue[l.id][nextAt(l)].id];
    const lane = pool.sort((a, b) => eff(b) - eff(a) || head(b).rank - head(a).rank || head(b).holds - head(a).holds || a.id.localeCompare(b.id))[0];
    const [ticket] = queue[lane.id].splice(nextAt(lane), 1);
    picks.push({ ticket, lane: lane.id });
    used[lane.id] = (used[lane.id] ?? 0) + 1;
    const k = okey(lane.id, ticket.outcome);
    usedO[k] = (usedO[k] ?? 0) + 1;
    free--;
  }
  return { picks, running, used, usedO, usedBefore, usedOBefore, okey };
}

// One plain line on why a ticket is not starting (or that it starts next).
export function explain(db, ticketId, lanes = [], totalSlots = 1) {
  const t = db.ticket(ticketId);
  if (!t) return `no ticket ${ticketId}`;
  if (t.stage === 'done') return 'done';
  if (t.stage === 'running') return 'running now';
  const q = openQuestion(db, t.id);
  if (q) return `question round ${q.round} is open`;
  if (!['new', 'ready'].includes(t.stage)) return `stage is ${t.stage}`;
  if (!t.job) return 'no job is set';
  const openKids = db.tickets('parent=?', t.id).filter(k => !['done', 'stopped'].includes(k.stage));
  if (openKids.length) return `waits for ${openKids.length} open child ticket${openKids.length > 1 ? 's' : ''}`;
  const cycle = blockerCycles(db).find(c => c.includes(t.id));
  if (cycle) return `blocker cycle: ${cyclePath(db, t.id, cycle).join(' → ')}`;
  const openB = (t.blockers ?? []).filter(b => db.ticket(b)?.stage !== 'done');
  if (openB.length) return `blocker${openB.length > 1 ? 's' : ''} ${openB.join(', ')} ${openB.length > 1 ? 'are' : 'is'} open`;
  const laneId = laneFor(lanes, t);
  if (!laneId) return 'no lane accepts it';
  const lane = lanes.find(l => l.id === laneId);
  const s = planState(db, lanes, totalSlots);
  if (s.picks.some(p => p.ticket.id === t.id)) return `starts next in lane ${laneId}`;
  const count = (now, before) => (now === before ? `${now} of` : `${before} running, ${now - before} starting, max`);
  const u = s.used[laneId] ?? 0, ub = s.usedBefore[laneId] ?? 0;
  if (u >= lane.max) return `lane ${laneId} is full (${count(u, ub)} ${lane.max}${u === ub ? ' running' : ''})`;
  const k = s.okey(laneId, t.outcome), cap = outcomeCap(lane, t.outcome);
  const uo = s.usedO[k] ?? 0, uob = s.usedOBefore[k] ?? 0;
  if (uo >= cap) return `outcome ${t.outcome} is at its cap in lane ${laneId} (${count(uo, uob)} ${cap}${uo === uob ? ' running' : ''})`;
  const taken = s.running.length + s.picks.length;
  if (taken >= totalSlots) return `waits for a free slot (${taken} of ${totalSlots} slots in use or planned)`;
  return `waits behind higher-ranked work in lane ${laneId}`;
}
