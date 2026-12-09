// The readiness check and the slot split over lanes and pools. Plain code, no agent.
// A lane is a row: a filter (repositories or teams) and a fixed slot count; one catch-all lane takes the rest.
// An outcome lives in the lane of its home (its repository or team); every ticket of it runs there, except a job
// that a pool runs (triage, review), which runs in that pool. Inside a lane, free slots go by outcome order; one
// outcome waits on another only through a blocker between their tickets.
// A ticket waiting on a blocker or an answer is not ready, so it holds no slot.
import { layoutOf, modeOf } from './lanes.mjs';
import { stageFacts } from './stage.mjs';
import { prNumber } from './steps.mjs';

// A ticket is ready when the tracker holds it open (not in a state the config leaves unmapped), its stage allows
// work, every blocker is done, and no question waits for an answer.
// ctx (optional, from plan): byId, every ticket by id; asked, the ids with any question; billed, the repositories with
// an open billing alarm. Saves a query per ticket.
export function isReady(db, t, ctx) { return holdReason(db, t, ctx) === null; }

// The first reason a ticket is not ready, as { code, text, n? }, or null when it is ready. isReady and the explainer
// both ask this one function, so the rules and their reasons cannot drift.
export function holdReason(db, t, ctx) {
  if (!['new', 'ready'].includes(t.stage)) return { code: 'stage', text: `stage is ${t.stage}` };
  if ((t.intent ?? 'open') !== 'open') return { code: 'intent', text: `held: its intent is ${t.intent}` };
  if (!t.job) return { code: 'nojob', text: 'no job is set' };
  if (isGate(t)) return { code: 'gate', text: 'a gate: it closes with its outcome' };
  const open = (t.blockers ?? []).filter(b => (ctx ? ctx.byId.get(b) : db.ticket(b))?.stage !== 'done');
  if (open.length) return { code: 'blocked', text: `Blocked by ${open.join(', ')}`, open };
  // A blocked outcome holds everything under it, however deep: an outcome's blockers mean its work waits, not only its
  // review. A blocker that is this ticket or one of the tickets between it and that outcome is its own work, never a hold.
  const path = new Set([t.id]);
  for (let p = t.parent, hops = 0; p && !path.has(p) && hops < 50; hops++) {
    const a = ctx ? ctx.byId.get(p) : db.ticket(p);
    if (!a) break;
    path.add(a.id);
    const up = (a.blockers ?? []).filter(b => !path.has(b) && (ctx ? ctx.byId.get(b) : db.ticket(b))?.stage !== 'done');
    if (up.length) return { code: 'blocked', text: `its outcome ${a.id} is blocked by ${up.join(', ')}`, open: up };
    p = a.parent;
  }
  // An outcome waits for its open work children: its review runs once they have all settled (done or stopped).
  // A gate child (a closing ticket, a round review) never holds it.
  const kids = ctx ? ctx.kids.get(t.id) ?? [] : db.tickets('parent=?', t.id);
  const n = kids.filter(k => !isGate(k) && !['done', 'stopped'].includes(k.stage)).length;
  if (n) return { code: 'kids', text: `waits for ${n} open child ticket${n === 1 ? '' : 's'}`, n };
  if (ctx ? ctx.billed.has(t.repo ?? '') : billingHold(db, t.repo)) return { code: 'billing', text: 'held: the repository has an open billing question' };
  if ((!ctx || ctx.asked.has(t.id)) && openQuestion(db, t.id) !== null) return { code: 'question', text: 'Waits for your answer' };
  return null;
}

export const openQuestion = (db, ticketId) => db.openQuestion(ticketId);

// The open billing alarm of a repository: GitHub refused its checks for the account's billing, and the owner has not
// answered the question it raised yet. While it is open, no ticket of that repository is claimed.
export const billingKey = repo => `alarm:billing:${repo ?? ''}:`;
export function billingHold(db, repo) {
  const a = db.keyed(billingKey(repo)).at(-1);
  return a && !db.entries(a.ticket, 'answer').some(x => x.round === a.body.round) ? a : null;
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


// The outcome a ticket belongs to: its outcome, else its parent, else itself (a goal is its own outcome).
export const outcomeKey = t => t.outcome ?? t.parent ?? t.id;
export const settled = t => ['done', 'stopped'].includes(t.stage);
// A ticket is work unless it says gate.
export const isGate = t => t?.kind === 'gate';
// Urgent: the tracker's priority 1. It goes before every other ready ticket, whatever its lane, outcome or rank.
export const isUrgent = t => t.priority === 1;

// The layout from the config's lanes, slots and pools; a layout object passes through.
const asLayout = (lanes, slots, pools) => (lanes && !Array.isArray(lanes) && lanes.lanes ? lanes : layoutOf(lanes ?? [], slots, pools ?? []));

// Each outcome's place: its lane, order and whether it is done.
// all: every ticket. Returns { place: Map(key -> { id, lane, order, home, done, tickets }), route(t) }.
export function board(db, L, all = db.tickets()) {
  const byKey = new Map();
  for (const t of all) { const k = outcomeKey(t); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(t); }
  const rows = new Map(db.outcomes().map(o => [o.id, o]));
  const laneOfValue = new Map(), laneOfOutcome = new Map();
  for (const l of L.lanes) if (!l.catchAll) for (const v of l.values ?? []) laneOfValue.set(v, l.id);
  // A lane that lists outcomes (a lane by outcomes, kept from before lanes were rows) holds those outcomes wherever they live.
  for (const l of L.lanes) if (!l.catchAll) for (const o of l.outcomes ?? []) laneOfOutcome.set(o, l.id);
  const laneById = new Map(L.lanes.map(l => [l.id, l]));
  const catchAll = L.lanes.find(l => l.catchAll)?.id ?? null;
  const poolOfJob = new Map();
  for (const p of L.pools) for (const j of p.jobs) poolOfJob.set(j, p.id);
  const place = new Map();
  for (const [k, ts] of byKey) {
    const head = ts.find(t => t.id === k);
    // The home: the outcome ticket's repo (or team), else the most common one among its tickets.
    let home = head?.[L.key] ?? null;
    if (!home) {
      const n = {};
      for (const t of ts) if (t[L.key]) n[t[L.key]] = (n[t[L.key]] ?? 0) + 1;
      home = Object.entries(n).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
    }
    const rest = ts.filter(t => t.id !== k);
    // Done: the outcome is reached (its own ticket settled), or every ticket of it is done or stopped.
    const done = head ? settled(head) || (rest.length > 0 && rest.every(settled)) : ts.every(settled);
    const row = rows.get(k) ?? { order: Infinity, created: 0 };
    place.set(k, { id: k, lane: laneOfOutcome.get(k) ?? (home && laneOfValue.get(home)) ?? catchAll, order: row.order, created: row.created, home, done, tickets: ts });
  }
  // An outcome's position in its lane, from 0: the order the page shows and sets.
  const cells = new Map();
  for (const p of place.values()) { const c = p.lane ?? ''; if (!cells.has(c)) cells.set(c, []); cells.get(c).push(p); }
  for (const c of cells.values()) c.sort((a, b) => a.order - b.order || a.created - b.created || a.id.localeCompare(b.id)).forEach((p, i) => { p.pos = i; });
  // A lane that lists jobs takes only those jobs; any other job of its outcomes has no lane.
  const route = t => {
    if (poolOfJob.has(t.job)) return poolOfJob.get(t.job);
    const lane = place.get(outcomeKey(t))?.lane ?? null;
    const jobs = laneById.get(lane)?.jobs;
    return lane && (!jobs?.length || jobs.includes(t.job)) ? lane : null;
  };
  return { place, route };
}

// The order inside a lane or pool: outcome order, then the ticket's own rank, then its id.
// keep: the tickets whose build already runs; at a tie they go first, so equal work never swaps.
const byTurn = (B, keep = new Set()) => (a, b) => {
  const pa = B.place.get(outcomeKey(a)), pb = B.place.get(outcomeKey(b));
  return pa.order - pb.order || pa.created - pb.created || b.rank - a.rank || keep.has(b.id) - keep.has(a.id) || a.id.localeCompare(b.id);
};

// The runs that hold a slot: running, except a run whose job only re-checks a wait (its wait step stays 'waiting'
// while it looks). The planner and the API both count slots from this one list.
// True when the run has opened a pull request: the one case where a closed ticket's build should finish.
export function hasPr(db, runId) {
  try { prNumber(Object.fromEntries(db.runSteps(runId).map(x => [x.id, x.output]))); return true; } catch { return false; }
}

export function workingRuns(db) {
  const checking = db.checkingRuns();
  return db.runs(`state='running'`).filter(r => !checking.has(r.id));
}

// Runs now in each lane and pool, counted by where each running ticket routes today.
// The planner and every view of "used" count the same runs: the working ones.
export function usage(db, L, B = board(db, L), runs = workingRuns(db)) {
  const used = Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, 0]));
  for (const r of runs) {
    const t = db.ticket(r.ticket);
    const at = (t && B.route(t)) ?? r.lane;
    if (at in used) used[at]++;
  }
  return used;
}

// Pick the next tickets to start: each ready ticket in turn, while its lane or pool has a free slot.
// lanes: the config's lanes (or a layout); slots: the old machine total, read only to migrate lanes by jobs.
export function plan(db, lanes, slots, pools) {
  return planState(db, asLayout(lanes, slots, pools)).picks;
}

// One mode's view of a layout: lanes and pools in another mode keep their tickets but get no slot.
export function inMode(L, m) {
  const only = xs => xs.map(l => (modeOf(l) === m ? l : { ...l, slots: 0 }));
  return { ...L, lanes: only(L.lanes), pools: only(L.pools) };
}

// What the engine starts now, in one place for the controller and the API. live: the picks that start (none while
// paused or busy); planOnly: the picks a plan-only lane only records.
export function schedule(db, L, { paused = false, busy = false } = {}) {
  return { live: paused || busy ? [] : plan(db, inMode(L, 'live')), planOnly: paused ? [] : plan(db, inMode(L, 'plan-only')) };
}

// The builds that should run now if nothing ran: every working build competes again with every ready ticket.
// A build that is not picked should stop. At a tie the build that already runs wins, so equal work never swaps.
// A build whose ticket the tracker closed keeps its slot only when it already has a pull request: it finishes its last
// steps. A closed ticket with no pull request is stopped like a cancelled one.
export function ideal(db, lanes, slots, pools) {
  return planState(db, asLayout(lanes, slots, pools), { fresh: true }).picks;
}

function planState(db, L, { fresh = false } = {}) {
  const working = workingRuns(db);
  const running = fresh ? working.filter(r => db.ticket(r.ticket)?.stage === 'done' && hasPr(db, r.id)) : working;
  // A waiting run with no step left to wait on (a redo) is about to resume into agent work: it competes like a running build.
  const inc = new Set(fresh ? [...working, ...db.runs(`state='interrupted'`), ...db.runs(`state='waiting'`).filter(r => !db.waitingStep(r.id))].map(r => r.ticket).filter(id => ['new', 'ready', 'running', 'waiting'].includes(db.ticket(id)?.stage)) : []);
  // A ticket whose run is still open (a wait re-check, a resume) is never started twice.
  const busy = new Set(db.openRuns().map(r => r.ticket));
  const all = db.tickets();
  const ctx = { byId: new Map(all.map(t => [t.id, t])), asked: new Set([...stageFacts(db.raw)].filter(([, f]) => f.asked).map(([id]) => id)) };
  const billedRepos = [...new Set(db.keyed('alarm:billing:').map(a => a.body.repo ?? ''))];
  ctx.billed = new Set(billedRepos.filter(r => billingHold(db, r)));
  for (const r of billedRepos) if (!ctx.billed.has(r)) db.clearAlarm(`billing:${r}`); // answered: the alarm clears
  ctx.kids = new Map();
  for (const t of all) if (t.parent) { if (!ctx.kids.has(t.parent)) ctx.kids.set(t.parent, []); ctx.kids.get(t.parent).push(t); }
  // An open Urgent ticket's open blockers, and theirs, rank as Urgent too: the hold that keeps it waiting lifts first.
  const urgent = new Set();
  const lift = t => { if (!t || urgent.has(t.id) || settled(t)) return; urgent.add(t.id); for (const b of t.blockers ?? []) lift(ctx.byId.get(b)); };
  for (const t of all) if (isUrgent(t)) lift(t);
  const B = board(db, L, all);
  const cap = Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, x.slots]));
  const used = usage(db, L, B, running);
  const can = t => (inc.has(t.id) ? isReady(db, { ...t, stage: 'ready' }, ctx) : !busy.has(t.id) && isReady(db, t, ctx));
  // Lanes by outcomes keep their rank (a higher lane goes first) and their minimum (a lane below it goes first).
  const rank = Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, x.rank ?? 0]));
  const min = Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, x.min ?? 0]));
  const turn = byTurn(B, inc);
  const ready = all.filter(t => can(t) && B.route(t)).sort((a, b) => urgent.has(b.id) - urgent.has(a.id) || rank[B.route(b)] - rank[B.route(a)] || turn(a, b));
  // Lanes by outcomes share the machine total, so their slots may add up to more: then the total caps the sum.
  const shared = (L.total ?? Infinity) < Object.values(cap).reduce((n, x) => n + x, 0);
  let room = shared ? L.total - Object.values(used).reduce((n, x) => n + x, 0) : Infinity;
  const picks = [], taken = new Set();
  // An Urgent ticket takes a free slot of its lane in the first pass, before any lane's minimum.
  for (const below of [(at, t) => used[at] < (urgent.has(t.id) ? cap[at] : Math.min(min[at], cap[at])), at => used[at] < cap[at]]) for (const t of ready) {
    const at = B.route(t);
    if (room <= 0 || taken.has(t.id) || !below(at, t)) continue;
    picks.push({ ticket: t, lane: at }); used[at]++; room--; taken.add(t.id);
  }
  return { picks, ready, B, cap };
}

const nth = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// One plain line on why a ticket is not starting (or that it starts next).
export function explain(db, ticketId, lanes = [], slots = 1, pools = [], opts) {
  const t = db.ticket(ticketId);
  return t ? explainer(db, asLayout(lanes, slots, pools), opts)(t) : `no ticket ${ticketId}`;
}

// The same lines for many tickets: the plan, cycles and children are read once.
export function explainer(db, L, { paused = false } = {}) {
  let s, cycles;
  const state = () => (s ??= planState(db, inMode(L, 'live')));
  return t => {
    if (t.stage === 'done') return 'done';
    if (t.stage === 'running') return 'running now';
    if (openQuestion(db, t.id)) return 'Waits for your answer';
    const hold = holdReason(db, t);
    if (hold && hold.code !== 'blocked') return hold.text;
    cycles ??= blockerCycles(db);
    const cycle = cycles.find(c => c.includes(t.id));
    if (cycle) return `blocker cycle: ${cyclePath(db, t.id, cycle).join(' → ')}`;
    if (hold) return hold.text;
    const st = state();
    const at = st.B.route(t);
    if (!at) return 'no lane accepts it';
    const mode = modeOf([...L.lanes, ...L.pools].find(x => x.id === at) ?? {});
    if (mode !== 'live') return `${at} is ${mode}: it starts nothing`;
    if (paused) return typeof paused === 'string' ? paused : 'starts are paused';
    if (st.picks.some(x => x.ticket.id === t.id)) return `starts next in ${at}`;
    const line = st.ready.filter(x => st.B.route(x) === at);
    const n = line.findIndex(x => x.id === t.id) + 1;
    return `${nth(n || line.length + 1)} in ${at}, ${plural(st.cap[at], 'slot')}`;
  };
}
