// Where a new run's agent steps go when remote slots are on (adapters.agent.remoteSlots, adapters/agent/remote.mjs): the other
// machine, a burst cell, this one, or nowhere yet. A ticket takes a free burst cell first (a Railway instance, adapters/agent/railway.mjs)
// when a cell may take it; else it goes to the other machine while that has a free remote slot and may take the ticket's repository
// (adapters/agent/remote.mjs reachOf), and so does a run with no repository when the settings name a home repository; every other run needs a free local slot
// (the machine total less the remote slots). With remote slots off every run is local and nothing here limits it.
// A run goes only to a place that has what its ticket needs (src/needs.mjs mayRun).
import { OPEN_RUN } from './stage.mjs';
import { workingRuns, sideRuns, cancelled, GOES } from './router.mjs';
import { PLACE, DOWN, DOWN_WHY, BOUND, DIRECT } from '../adapters/agent/remote.mjs';
import { MOVED, burstCells, limitOf, placeOf, isAway, farLost, jobLeft, backgroundOn, PUSHFAULTS } from '../adapters/agent/cells.mjs';
import { freeSlots } from '../adapters/hosts.mjs';
import { openBurst, railwayHeld, noRoomHold, noRoomRecheck, CELL, SLOT } from './burst.mjs';
import { SIDE_JOBS, SIDE_LIMIT } from './job-kinds.mjs';
import { busyReason } from '../adapters/platform/index.mjs';
import { rewriteDue } from './rewrite-due.mjs';
import { needsOf, lacking, mayRun, placeKind, dropNeeds, PLACES } from './needs.mjs';
import { mayTake, noHost, pinnedOf, OTHER, RAILWAY } from './may-host.mjs';

export { rewriteDue, burstCells, limitOf, farLost };
// GET /api/cells `pinned` and `keptHere`: the open tickets that only the engine machine may host now, by what each lacks elsewhere,
// worked out from mayHost at each call (src/may-host.mjs pinnedOf). keptHere counts them.
const pinnedView = (db, remote, burst) => { const pinned = pinnedOf(db, remote, { cells: !!burst }); return { keptHere: Object.fromEntries(Object.entries(pinned).map(([k, v]) => [k, v.length])), pinned }; };
const KEPT = OPEN_RUN; // a run in one of these may go on: its place stays

// The rows of a ticket that is done, cancelled or gone are dropped: its needs and its push faults. A need goes too when
// the ticket changed (src/needs.mjs dropNeeds).
function dropFinished(db) {
  const over = id => { const t = db.ticket(id); return !t || t.stage === 'done' || cancelled(t); };
  dropNeeds(db, over);
  for (const key of db.kvKeys(PUSHFAULTS)) if (over(key.slice(PUSHFAULTS.length))) db.kvDelete(key);
}

// The runs that hold a cell now: { remote: [run], burst: [run], local: [run] }. A place of a run that has ended is dropped, and
// so are the rows of a ticket that has (dropFinished).
// A run that stays here (staysHere: a step of it rewrites its branch) holds a local cell, as a run with no place does.
// A run that went on into work (goOn) holds its cell from that moment: its step stays marked waiting until its job starts, and
// until then it reads as a run that only re-checks a wait (src/router.mjs checkingRuns), which holds none.
// The answer is kept while the tables it reads stand still: a pass asks it many times and each ask scanned every place row
// (live, 2026-12-26: cells, seats and dropFinished held a fifth of the engine's time). Each caller gets its own lists.
const CELLS_FROM = ['tickets', 'runs', 'steps', 'intake', 'entries:answer'];
export function cells(db) {
  const kept = db.viewMemo ? db.viewMemo('cells', CELLS_FROM, () => readCells(db)) : readCells(db);
  return Object.fromEntries(Object.entries(kept).map(([kind, runs]) => [kind, [...runs]]));
}
function readCells(db) {
  const counted = workingRuns(db), self = new Set(counted.map(r => r.id)), going = [];
  for (const key of db.kvKeys(GOES)) {
    const r = db.run(key.slice(GOES.length));
    if (r?.state === 'running' && !self.has(r.id)) going.push(r); else db.kvDelete(key);
  }
  // A side job holds no local cell. One that an earlier version sent to another machine holds its cell there until it ends.
  const working = [...counted, ...going].filter(r => !SIDE_JOBS.has(r.job) || isAway(db, r.id)), open = new Set(working.map(r => r.id)), far = new Set();
  dropFinished(db);
  for (const mark of [MOVED, BOUND, DIRECT]) for (const key of db.kvKeys(mark)) if (!KEPT.includes(db.run(key.slice(mark.length))?.state)) db.kvDelete(key);
  for (const key of db.kvKeys(PLACE)) {
    const id = key.slice(PLACE.length);
    if (open.has(id)) far.add(id);
    else if (!KEPT.includes(db.run(id)?.state)) db.kvDelete(key);
  }
  const on = r => String(placeOf(db, r.id)).startsWith('burst:');
  return { remote: working.filter(r => far.has(r.id) && !on(r)), burst: working.filter(r => far.has(r.id) && on(r)), local: working.filter(r => !far.has(r.id)) };
}

// The longest limit, in ms, of the agent steps a runbook holds, those of the runbooks it reaches through workflow steps included
// (src/runner.mjs bundleOf); 0 for none. limitMs: the agent's own limit of a step (adapters/agent/cli.mjs).
export function longestAgentMs(runbook, limitMs) {
  if (!runbook || !limitMs) return 0;
  const books = [runbook, ...Object.values(runbook.children ?? {})];
  return Math.max(0, ...books.flatMap(rb => (rb.steps ?? []).filter(s => s.kind === 'agent').map(s => Number(limitMs(s)) || 0)));
}

// Why no new run goes to the other machine now: 'load' when its last meter (meters.remote, src/meters.mjs) is past the guard
// (remoteSlots.guard: loadPerCore is its load for each core, freeRatio its free memory of the total, as the local load guard), else
// null. No guard, no meter, a meter that says no numbers, or one older than three of its periods holds nothing.
export function remoteHold(meter, guard, now) {
  if (!guard || !meter?.host?.cores || !meter.load || !meter.memory?.total) return null;
  if (!(now - meter.asOf <= 3 * (meter.everySec ?? 15) * 1000)) return null;
  const why = busyReason({ load: meter.load.one / meter.host.cores, freeRatio: meter.memory.free === null ? null : meter.memory.free / meter.memory.total }, { maxLoad: guard.loadPerCore ?? Infinity, minFree: guard.freeRatio ?? 0 });
  return why ? 'load' : null;
}

// May this ticket run on the other machine's kind of cell at all: no side job, no agent step longer than the longest job that machine
// takes (that step runs here, so a far cell would be held for nothing), and nothing that keeps it here: an old hold or a step that
// rewrites its branch. What keeps a ticket here counts only while this machine has what the ticket needs.
const remoteFits = (db, ticket, remote, longestMs) => !(longestMs > remote.timeoutMin * 60_000) && !SIDE_JOBS.has(ticket?.job)
  && (!mayRun(db, ticket, remote, 'here') || !rewriteDue(db, ticket?.id));
const otherOk = (db, ticket, remote, longestMs) => (ticket?.repo ? remote.repos.includes(ticket.repo) : !!remote["home"]) && mayTake(db, OTHER, ticket, remote) && remoteFits(db, ticket, remote, longestMs);
// A ticket that may take a burst cell: a cell may take its repository (cellRepos; a run with no repository never does).
const cellsOk = (db, ticket, remote, longestMs) => !!ticket?.repo && (remote.cellRepos ?? remote.repos).includes(ticket.repo) && mayTake(db, RAILWAY, ticket, remote) && remoteFits(db, ticket, remote, longestMs);
export const railwayFits = (db, ticket, remote, longestMs = 0) => !!remote && !noRoomHold(db) && cellsOk(db, ticket, remote, longestMs);
// May a new pick, or a run placed again, take a slot of this machine? Always, unless the setting remoteSlots.thisMachine is `needed`:
// then only a ticket that no other place can host. A place that is full, down or held still can, so the ticket waits for it. A place
// with 0 slots cannot, nor can Railway with no burst open. A run already here goes on here (roomHere).
export const needsHere = (db, ticket, remote, longestMs = 0) => remote?.thisMachine !== 'needed' || SIDE_JOBS.has(ticket?.job)
  || !((limitOf(db, 'remote', remote.slots) > 0 && otherOk(db, ticket, remote, longestMs))
    || ((openBurst(db) || burstCells(db).length) && limitOf(db, 'burst', 1) > 0 && cellsOk(db, ticket, remote, longestMs)));

// Why a ticket with a need waits, in words for its card, or null: it has none, or a place that has it is free. free: the free slots of
// each place { here, other, cells }.
export function needWhy(db, ticket, remote, free, longestMs = 0) {
  const needs = remote ? needsOf(db, ticket, remote) : [];
  if (!needs.length) return null;
  const has = Object.keys(PLACES).filter(p => !lacking(remote, p, needs).length), list = needs.join(', '), words = ps => ps.map(p => PLACES[p]).join(' and ');
  if (!has.length) {
    const held = noHost(db, { ticket: ticket?.id ?? null, step: null, needs }, { remote });
    return `needs ${list}: ${held.reason}. It starts when a machine that has them is added`;
  }
  const may = has.filter(p => p === 'here' || (p === 'other' ? otherOk : cellsOk)(db, ticket, remote, longestMs));
  if (!may.length) return `needs ${list}, which only ${words(has)} has, and it cannot take this ticket: its repository is not one it may clone, or a step is longer than ${remote.timeoutMin} minutes`;
  return may.length === Object.keys(PLACES).length || may.some(p => free[p] > 0) ? null : `needs ${list}, which only ${words(has)} has, and no slot is free there`;
}

// The burst cells that are up and hold no run. A cell whose last job is still open there (its run ended with the job running,
// adapters/agent/cells.mjs cellJob) takes no job: it is busy until it stops.
function freeCells(db) {
  if (noRoomHold(db)) return [];
  if (noRoomRecheck(db)) return freeCellsAll(db).slice(0, 1);
  return freeCellsAll(db);
}
function freeCellsAll(db) {
  const held = new Set(cells(db).burst.map(r => String(placeOf(db, r.id)).slice('burst:'.length)));
  const free = burstCells(db).filter(c => c.state === 'up' && !c.older && !held.has(c.id) && !jobLeft(db, c.id, null) && !backgroundOn(db, c.id).length);
  // The cell of a run that waits is given last, so that run finds its own cell again when another one is free.
  const kept = new Set(db.kvKeys(PLACE).filter(k => KEPT.includes(db.run(k.slice(PLACE.length))?.state)).map(k => String(db.kv(k)).replace(/^burst:/, '')));
  return [...free.filter(c => !kept.has(c.id)), ...free.filter(c => kept.has(c.id))];
}
export const freeCell = db => freeCells(db)[0] ?? null;

// The run takes the free cell: its place names the cell, the cell is no longer idle, and its end counts as a burst cell's (SLOT). False when no cell is free.
export function takeCell(db, runId) {
  const c = freeCell(db);
  if (!c) return false;
  db.kv(`${PLACE}${runId}`, `burst:${c.id}`);
  db.kv(`${SLOT}${runId}`, c.id);
  db.kvJson(`${CELL}${c.id}`, { ...c, run: runId, idleSince: null });
  return true;
}

// The tickets whose run holds a burst cell, or keeps its place on one while it waits. Such a run is on Railway, so the planner
// counts it against no machine total (src/router.mjs planState, L.off).
export function onCells(db) {
  const out = new Set();
  for (const key of db.kvKeys(PLACE)) {
    if (!String(db.kv(key)).startsWith('burst:')) continue;
    const r = db.run(key.slice(PLACE.length));
    if (r && KEPT.includes(r.state)) out.add(r.ticket);
  }
  return out;
}

// The places that are free now, counted once for a whole pass: the function it gives answers 'remote', 'burst', 'local', or null
// when no cell of the kind this ticket may take is free, and each place it gives is taken, so the next ticket asked sees one fewer.
// The start plan asks it for every ticket before it gives the ticket a slot (src/router.mjs planState, L.seat): a ticket with no
// place uses no slot of the plan, and the next ticket that has a place is picked (live, 2026-12-22: two tickets that ran only
// here were picked while the local cells were full, and three free cells on the other machine stayed empty).
// A ticket whose need only this machine meets (src/needs.mjs) stays here, and so does one with an old hold or whose next step
// rewrites its branch (rewriteDue). A side job never takes a remote or burst cell. Every new run also stays off the other machine
// while `held` (remoteHold) says it is over its guard; a run already there keeps its place. A burst cell runs on Railway, not on
// that machine, so the guard does not hold it. full: the machine total has no slot left for this run (the planner's `over` pick),
// so only a burst cell takes it. longestOf: the longest agent step of a ticket's job, in ms.
// seat.far(ticket): may it go to the other machine now. seat.wanted: the tickets it gave no place that may take a burst cell.
// caps: { local, remote }, the slots each machine may fill while heat cuts them (src/controller.mjs checkHeat); a cut on one machine
// sends the tickets that may go to the other one there, and leaves that machine's slots as they are.
// The order a new start and a go-on try the places: the Production Mac ('remote'), Railway ('burst'), this Mac ('local').
export const ROUTE_ORDER = ['remote', 'burst', 'local'];
export function seats(db, { remote, total, held = null, caps = {}, longestOf = () => 0, onNone = null }) {
  if (!remote) return Object.assign((ticket, full = false) => (full ? null : 'local'), { could: (ticket, full = false) => (full ? [] : ['local']), far: () => false, off: () => null, railway: () => false, only: () => true, needed: () => true, hold: (kind, full = false) => (full ? null : 'local'), wanted: 0 });
  const used = cells(db), open = !held && !(Number(db.kv(DOWN) ?? 0) > db.now());
  const free = freeSlots({ remote, total, used, caps, limit: (key, n) => limitOf(db, key, n), freeCells: () => freeCells(db) });
  const roomIn = kind => free[kind] > 0;
  const far = (ticket, longestMs = longestOf(ticket)) => open && otherOk(db, ticket, remote, longestMs), hereOk = ticket => mayRun(db, ticket, remote, 'here');
  const needed = (ticket, longestMs = longestOf(ticket)) => needsHere(db, ticket, remote, longestMs);
  // The places that have a free slot that can host the ticket, in the one order a start tries them: the Production Mac, then Railway,
  // then this Mac (ROUTE_ORDER). The place a ticket takes is the first of them, and the slot view reads the same list.
  const could = (ticket, full = false, longestMs = longestOf(ticket)) => ROUTE_ORDER.filter(kind => kind === 'remote' ? !full && free.remote > 0 && far(ticket, longestMs)
    : kind === 'burst' ? free.burst > 0 && railwayFits(db, ticket, remote, longestMs)
      : !full && roomIn('local') && hereOk(ticket) && needed(ticket, longestMs));
  const seat = (ticket, full = false, longestMs = longestOf(ticket)) => {
    if (SIDE_JOBS.has(ticket?.job)) return hereOk(ticket) ? 'local' : null; // it runs here beside the slots and uses none
    const where = could(ticket, full, longestMs)[0] ?? null;
    if (where) free[where]--; else if (railwayFits(db, ticket, remote, longestMs)) seat.wanted++;
    if (!where && onNone) onNone(ticket, free.remote); // the start pass asks it for a ticket it finds no place for (src/mac-starts.mjs)
    return where;
  };
  // only(ticket): it can run nowhere but here, on no cell of the other machine and on no Railway cell.
  const only = (ticket, longestMs = longestOf(ticket)) => hereOk(ticket) && needed(ticket, longestMs) && !far(ticket, longestMs) && !(free.burst > 0 && railwayFits(db, ticket, remote, longestMs));
  // hold(kind): the run already has a place (the other machine, or here) and needs a free cell of that kind: 'remote', 'local' or null. A place on the other machine has no free cell while that machine is held for load (as roomFar reads it).
  const hold = (kind, full = false) => (kind === 'local' && full) || (kind === 'remote' && held) || free[kind] <= 0 ? null : (free[kind]--, kind);
  // off(ticket): the ticket may go to the other machine, but that machine takes no new run now: { kind: 'down' | 'load', why, until }, else null.
  const off = (ticket, longestMs = longestOf(ticket)) => {
    if (open || !otherOk(db, ticket, remote, longestMs)) return null;
    const until = Number(db.kv(DOWN) ?? 0);
    return until > db.now() ? { kind: 'down', why: db.kv(DOWN_WHY) || null, until } : { kind: 'load', why: 'its load is past the guard', until: null };
  };
  // railway(ticket): the ticket may take a Railway cell and none is free.
  const railway = (ticket, longestMs = longestOf(ticket)) => free.burst <= 0 && railwayFits(db, ticket, remote, longestMs);
  // why(ticket): why a ticket with a need waits (needWhy).
  const why = ticket => needWhy(db, ticket, remote, { here: SIDE_JOBS.has(ticket?.job) ? 1 : free["local"], other: open ? free.remote : 0, cells: free.burst }, longestOf(ticket));
  Object.assign(seat, { off, railway, why, needed, could });
  return Object.assign(seat, { far, only, hold, wanted: 0, free, localSlots: free["local"], own: used["local"].map(x => x.id) });
}

// The place of one run, asked alone: seats() for a single ticket. placeDecision also gives `could`, the places that had a free slot
// that could host it, in order: `where` is the first of them.
export function placeDecision(db, ticket, { remote, total, longestMs = 0, held = null, caps = {}, full = false }) {
  const seat = seats(db, { remote, total, held, caps });
  const could = seat.could(ticket, full, longestMs);
  return { where: seat(ticket, full, longestMs), could };
}
export function placeRun(db, ticket, opts) {
  return placeDecision(db, ticket, opts).where;
}

// May a run that goes on (a waiting run's resume, an interrupted run's restart) take a local cell now? A new pick asks placeRun; a
// resume asked only the lane plan, which counts the whole total, remote runs and local runs alike: a waiting run came back into a
// full local side while remote cells stood free (seen: 5 local cells of 3, 2026-12-22). Yes with remote slots off, for side work, and for a run placed on the other machine (it keeps its place); otherwise
// only while the local cells in use are under the machine total less the remote slots. Over it (the setting was lowered) nothing
// is stopped, and nothing more goes on here until the count is back under. localCap: the local slots heat leaves (src/controller.mjs).
// reserved: the local slots kept for urgent tickets that run only here and stand ahead of this run (src/controller.mjs hereFirst).
export function roomHere(db, run, { remote, total, localCap = Infinity, reserved = 0 }) {
  const kind = placeKind(placeOf(db, run.id));
  if (!SIDE_JOBS.has(run.job) && kind !== 'cells' && !mayRun(db, run.ticket ? db.ticket(run.ticket) : null, remote, kind)) return false; // this place lacks what it needs
  if (!remote || SIDE_JOBS.has(run.job) || isAway(db, run.id)) return true;
  return cells(db).local.length + reserved < Math.min(Math.max(0, total - remote.slots), localCap);
}

// May a run placed on the other machine go on there now? The check a new pick has (seats): a remote cell is free (the slots, less
// the cut of heat: remoteCap) and the other machine is under its guard (held). A run that has no place there is not asked. Live,
// 2026-12-23: waiting and interrupted runs went back to the other machine without it, '4 of 2 remote'.
export function roomFar(db, run, { remote, remoteCap = Infinity, held = null }) {
  if (!remote || SIDE_JOBS.has(run.job) || placeOf(db, run.id) !== 'remote') return true;
  if (!mayRun(db, run.ticket ? db.ticket(run.ticket) : null, remote, 'other')) return false;
  return !held && cells(db).remote.length < Math.min(limitOf(db, 'remote', remote.slots), remoteCap);
}

// The one way a run gets to work on a cell: a new pick placed here, a waiting run's resume, an interrupted run's restart, a run whose
// job the other machine did not take. In one transaction it asks for a local cell when the run needs one (roomHere), makes the
// move `go` (false: the move was lost) and counts the run on its cell from then on (cells). Each run asked the count by itself
// before, and a run that went on was not counted until its job started: the runs of one pass each took the last free cell (live,
// 2026-12-22: 5 local runs of 3, three within a minute). away: placeRun gave the run a cell on the other machine or a burst cell
// in this pass, so it asks for none here. False: no local cell is free, or the move was lost; nothing is changed.
export function goOn(db, run, at, go, away = false) {
  return db.tx(() => {
    if ((!away && !roomHere(db, run, at)) || !roomFar(db, run, at)) return false;
    // The places that could host the run, read before it takes its own: recorded with the one it takes (src/route-order.mjs).
    const t = run.ticket && at.remote && !SIDE_JOBS.has(run.job) ? db.ticket(run.ticket) : null;
    const could = t ? seats(db, { remote: at.remote, total: at.total, held: at.held ?? null, caps: { local: at.localCap, remote: at.remoteCap } }).could(t) : null;
    if (!go()) return false;
    if (t) {
      const placed = String(placeOf(db, run.id));
      try { db.routeStart({ run: run.id, ticket: run.ticket, kind: 'go-on', took: away ? (placed.startsWith('burst:') ? 'burst' : 'remote') : 'local', could: JSON.stringify(could) }); } catch { /* the record never stops a run */ }
    }
    if (at.remote || SIDE_JOBS.has(run.job)) db.kv(`${GOES}${run.id}`, db.now());
    db.kvDelete(`${MOVED}${run.id}`);
    return true;
  });
}

// The cells as a person reads them (GET /api/cells): each cell is free or holds one run, with the step that run is in. With a
// burst block (src/burst.mjs) it also gives the open burst, or null, the third row `burstCells` (each cell that is up or starting,
// with its run or null) and the limits the owner may change; while the other machine's meter holds new runs (remoteHold), why; while
// Railway limits the engine's calls, when the next one goes and why (burstHeldUntil, burstHeldReason).
// `side`: the limit of side jobs and the ones that run now, apart from the slots they do not hold (src/router.mjs sideRuns).
export function cellView(db, { remote, total, side = SIDE_LIMIT, burst = null, held = null }) {
  const used = cells(db), hold = burst && railwayHeld(db), noRoom = burst && noRoomHold(db);
  const one = r => { const t = db.ticket(r.ticket); return { run: r.id, ticket: r.ticket, title: t?.title ?? null, repo: t?.repo ?? null, lane: r.lane ?? null, step: db.runSteps(r.id).filter(s => s.state === 'running').at(-1)?.id ?? null, since: r.started ?? null }; };
  const row = (runs, n) => [...runs.map(one), ...Array.from({ length: Math.max(0, n - runs.length) }, () => null)];
  const downUntil = Number(db.kv(DOWN) ?? 0);
  const slots = remote ? limitOf(db, 'remote', remote.slots) : 0;
  const byId = new Map(used.burst.map(r => [String(placeOf(db, r.id)).slice('burst:'.length), r]));
  const third = () => burstCells(db).filter(c => c.state === 'up' || c.state === 'starting').map(c => ({ cell: c.id, state: c.state, commit: c.ref ?? null, latest: c.ref ? !c.older && !c.behind : null, run: byId.has(c.id) ? one(byId.get(c.id)) : null, ...(backgroundOn(db, c.id)[0] && { why: `it holds the background work of ${backgroundOn(db, c.id)[0].run} until its look` }) }));
  return { ...pinnedView(db, remote, burst), side: { limit: side, runs: sideRuns(db).map(r => ({ ...one(r), job: r.job })) }, local: row(used["local"], remote ? Math.max(0, total - remote.slots) : total), remote: remote ? row(used.remote, Math.max(slots, used.remote.length)) : [], ...(remote && downUntil > db.now() ? { remoteDownUntil: downUntil, remoteDownReason: db.kv(DOWN_WHY) } : {}), ...(remote && held && { remoteHeldFor: held }),
    ...(burst && { burst: openBurst(db), burstCells: third(), limits: { remote: slots, burst: Math.min(burst.maxCells, limitOf(db, 'burst', burst.cells)), maxCells: burst.maxCells } }),
    ...(noRoom && { burstNoRoomUntil: noRoom.until, burstNoRoomReason: `every Claude login of the Railway cells is near its limit, so no cell starts and no job goes there until ${noRoom.reset ? 'a login limit resets' : 'the next recheck with one cell'} (${new Date(noRoom.until).toISOString()}): ${noRoom.why}` }),
    ...(hold && { burstHeldUntil: hold.until, burstHeldReason: hold.why }) };
}
