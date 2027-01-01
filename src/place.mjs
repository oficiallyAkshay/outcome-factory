// Where a run's agent steps go when remote slots are on (adapters.agent.remoteSlots, adapters/agent/remote.mjs), by one rule
// (adapters/agent/cells.mjs placesLeft): the first place, in this order, that has a free slot and that this run has not failed on: a
// Railway cell (adapters/agent/railway.mjs), the other machine, this machine. This machine takes a run only after it failed on both other
// places, or when the settings hold neither. A place that is down, held or full is waited for. With remote slots off every run is local
// and nothing here limits it.
// A proof check and an outcome's review (src/job-kinds.json here) run on this machine alone, whatever the rule says, and each holds
// one slot of it and one of its work stream (hereUse, hereWait). Heat lowers the local slots they share with builds; one of them may
// still start above that limit while none works here (aboveCap).
import { OPEN_RUN } from './stage.mjs';
import { workingRuns, sideRuns, cancelled, usage, board, GOES } from './router.mjs';
import { PLACE, DOWN, DOWN_WHY, DOWN_FULL, DIRECT } from '../adapters/agent/remote.mjs';
import { MOVED, FAILED_AT, ENGINE_WAIT, PLACE_WORDS, burstCells, limitOf, placeOf, isAway, farLost, jobLeft, failedAt, placesLeft, mayHere, PUSHFAULTS, REFUSEDFILES, needsHere } from '../adapters/agent/cells.mjs';
import { HOSTS, freeSlots, routeOrder, kindsOf, keyHolding, homeKey, farKey, cellsKey, cellIdOf, cellMark, isHome, isAway as awayHost, markPlace as markOn, releasePlace, roomOn as roomOnHost } from '../adapters/hosts.mjs';
import { openBurst, railwayHeld, noRoomHold, noRoomRecheck, CELL, SLOT } from './burst.mjs';
import { SIDE_JOBS, HERE_JOBS, SIDE_LIMIT, kindNeeds } from './job-kinds.mjs';
import { farHas } from './sheets.mjs';
import { busyReason } from '../adapters/platform/index.mjs';
import { rewriteDue } from './rewrite-due.mjs';
import { clock } from './time.mjs';
import { hereWaiting, HERE_LAST } from './here-wait.mjs';

export { rewriteDue, burstCells, limitOf, farLost };
const KEPT = OPEN_RUN; // a run in one of these may go on: its place stays

// The push faults of a ticket that is done, cancelled or gone are dropped.
function dropFinished(db) {
  const over = id => { const t = db.ticket(id); return !t || t.stage === 'done' || cancelled(t); };
  for (const p of [PUSHFAULTS, REFUSEDFILES]) for (const key of db.kvKeys(p)) if (over(key.slice(p.length))) db.kvDelete(key);
}

// The runs that hold a cell now: { remote: [run], burst: [run], local: [run] }. A place of a run that has ended is dropped, and
// so are the rows of a ticket that has (dropFinished), and the marks of a run that has (its list of failed places too).
// A run with no place holds a local cell.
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
  for (const mark of [MOVED, DIRECT, FAILED_AT, ENGINE_WAIT]) for (const key of db.kvKeys(mark)) if (!KEPT.includes(db.run(key.slice(mark.length))?.state)) db.kvDelete(key);
  for (const key of db.kvKeys(PLACE)) {
    const id = key.slice(PLACE.length);
    if (open.has(id)) far.add(id);
    else if (!KEPT.includes(db.run(id)?.state)) db.kvDelete(key);
  }
  const mark = r => (far.has(r.id) ? placeOf(db, r.id) : null);
  return Object.fromEntries(HOSTS.map(h => [h.key, working.filter(r => keyHolding(mark(r)) === h.key)]));
}

// What is in use now for a run that runs only here: the runs on this machine and the local limit, and the runs of each work stream.
// A run whose stop has not ended still holds both. L: the layout with the configured slots. localCap: the local slots heat leaves.
// except: the run that asks, so it never waits for the slot it holds itself.
export function hereUse(db, { L, total = L.total, machine = total, remote = null, localCap = Infinity, heatCap = Infinity }, except = null) {
  const { [homeKey()]: onThis, [farKey()]: onOther, [cellsKey()]: burst } = cells(db), stopping = db.runsIn('cancelling').filter(r => !SIDE_JOBS.has(r.job));
  const other = r => r.id !== except;
  const limit = Math.max(0, Math.min(total - (remote?.slots ?? 0), localCap));
  return {
    keep: localKeep(db, limit).here,
    reviewKeep: reviewKeep(db, limit),
    // May one proof check or review start above the heat limit now (aboveCap)? Read as hereWait and roomHere read it.
    above: aboveCap(db, { total, remote, localCap }, except),
    busy: [...onThis, ...stopping.filter(r => !isAway(db, r.id))].filter(other).length,
    limit,
    // The local slots as Settings give them, not lowered by heat (what `above` is held under). The slots of the streams do not lower it.
    slots: Math.max(0, total - (remote?.slots ?? 0)),
    // The machine total as Settings give it, lowered by heat when the caller passes `heatCap` (only the anyStream rule reads it).
    settings: Math.max(0, Math.min(machine - (remote?.slots ?? 0), heatCap)),
    lanes: L ? Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, x.slots])) : {},
    used: L ? usage(db, L, board(db, L), [...onThis, ...onOther, ...burst, ...stopping].filter(other)) : {},
  };
}
// Why a run that runs only here, of the work stream `lane`, waits now; null when it may work. anyStream: a proof check the owner
// asked for, in a stream with no slot: it takes a slot of the machine alone. ignoreKeep: read the wait as if no slot were kept for
// a build or a review (src/place.mjs localKeep, reviewKeep): the mark of a wait asks it, so a slot that is kept is no wait of its own.
// check: the run is a proof check the owner did not ask for; it leaves the free slot to a review that waits.
// With every slot heat leaves in use, one run that runs only here may start above that limit (aboveCap, hotStart); the others wait.
// The one rule that says a step only this machine can host, read from the words of a refusal or a failure: its pictures and pages
// (.report/) or edited files are held by the outbound screen and never leave this machine; its branch is rewritten, which needs a force
// push no other place makes; the signed-in browser of the other places is signed out. The router's check and `slots check --here-only`
// both read it. Returns the reason in short words, or null when another place could host the step.
export { needsHere };
export const HERE_FULL = 'no free slot on this machine';
export function hereWait(use, lane, { anyStream = false, ignoreKeep = false, check = false } = {}) {
  if (!anyStream && use.lanes[lane] !== undefined && use.used[lane] >= use.lanes[lane]) return `no free slot in the work stream ${lane}`;
  const limit = anyStream ? Math.max(use.limit, use.settings) : use.limit;
  if (use.busy < limit) {
    if (ignoreKeep) return null;
    const forReview = check ? use.reviewKeep ?? 0 : 0, kept = Math.max(use.keep ?? 0, forReview);
    if (use.busy < limit - kept) return null;
    return forReview > (use.keep ?? 0) ? 'the free slot of this machine is kept for a review that waits' : 'the free slot of this machine is kept for a build that waits';
  }
  // Every slot heat leaves is in use, but none of this kind works here: one proof check or review may start above the heat limit (aboveCap).
  if (!anyStream && hotStart(use)) return !ignoreKeep && check && (use.reviewKeep ?? 0) > 0 ? 'the free slot of this machine is kept for a review that waits' : null;
  return limit === 0 ? 'no slot is set for this machine' : HERE_FULL;
}
// Does the one start above the heat limit stand open for a run that runs only here? use: hereUse.
export const hotStart = use => use.limit > 0 && use.busy >= use.limit && use.above === true;
// The rule for a hot machine: heat lowers the local slots, and long designs may hold every slot it leaves, so no proof check and no review
// could start (a live fault: no check started for over 2 hours, 112 due). While one waits and none works on this machine, ONE of them
// may start above the heat limit, as long as the runs here stay below the local slots Settings give (not lowered by heat). Builds and
// designs stay under the heat limit. No limit (0 local slots or 0 under heat) starts nothing. total, remote, localCap: as roomHere reads them.
// except: the run that asks, so it never counts itself.
export function aboveCap(db, { total, remote = null, localCap = Infinity }, except = null) {
  const slots = Math.max(0, total - (remote?.slots ?? 0));
  if (!(Math.min(slots, localCap) > 0)) return false;
  const here = [...cells(db).local, ...db.runsIn('cancelling').filter(r => !SIDE_JOBS.has(r.job) && !isAway(db, r.id))].filter(r => r.id !== except);
  return here.length < slots && !here.some(r => HERE_JOBS.has(r.job));
}

// The local slots the machine leaves free for the other kind of run (nothing running is stopped). A proof check and a review (HERE_JOBS)
// and a build or design that may run only here share the local slots, and builds that fail on the other places once held all of them
// while about 40 checks were due (live, 2026-12-28). With 2 or more local slots: while a check or review waits for a slot of this machine
// and none works here, a build or design leaves one slot free (build: 1); and the other way round, while a build or design that may run
// only here waits and none works here, checks and reviews leave one (here: 1). With 1 slot the two kinds take turns: the kind that did
// not take the slot last goes first. The waits are the marks of src/here-wait.mjs. limit: the local slots now.
export function localKeep(db, limit) {
  const none = { build: 0, here: 0 };
  if (!(limit >= 1)) return none;
  const wantHere = hereWaiting(db, 'here'), wantBuild = hereWaiting(db, 'builds');
  if (!wantHere && !wantBuild) return none;
  const runs = cells(db).local;
  let build = wantHere && !runs.some(r => HERE_JOBS.has(r.job)), here = wantBuild && !runs.some(r => !HERE_JOBS.has(r.job) && !SIDE_JOBS.has(r.job));
  if (build && here) {
    if (limit >= 2) return none;
    if (db.kv(HERE_LAST) === 'here') build = false; else here = false;
  }
  return { build: build ? 1 : 0, here: here ? 1 : 0 };
}
// A review goes before a proof check: checks start first and there are far more of them, so with every local slot taken by checks a
// waiting review would never get one. While a review waits for a slot of this machine alone and no review works here, a proof check
// leaves one local slot free (a check the owner asked for may still take it). With 1 local slot the review goes first. The wait is the
// mark `reviews` of src/here-wait.mjs, which a tick that finds no such wait ends. limit: the local slots now.
export function reviewKeep(db, limit) {
  if (!(limit >= 1) || !hereWaiting(db, 'reviews')) return 0;
  return cells(db).local.some(r => r.job === 'review') ? 0 : 1;
}
// Is every local slot in use now (the limit read as roomHere reads it)? The wait of a build for a slot counts only then.
export const localFull = (db, { total, remote = null, localCap = Infinity }) => {
  const limit = Math.max(0, Math.min(total - (remote?.slots ?? 0), localCap));
  return limit > 0 && cells(db).local.length >= limit;
};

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

// May the ticket's run take a Railway cell now: it is no side job, the logins have room, and a cell is among the places left to it.
// The places left to a run by its kind of job. A side job runs here. A proof check and a review (HERE_JOBS) read the board data: they go
// by the one rule to a place whose own sheet says it has what the kind needs (src/sheets.mjs farHas), and to this machine when none
// says so. Every other job goes by the rule alone.
export function placesOf(db, ticket, remote, runId = null) {
  const job = ticket?.job;
  if (SIDE_JOBS.has(job) || !remote) return ['here'];
  const left = placesLeft(db, runId, remote);
  if (!HERE_JOBS.has(job)) return left;
  const has = farHas(db, remote), need = kindNeeds(job), may = left.filter(p => p === 'here' || need.every(n => (has[p] ?? []).includes(n)));
  return may.length ? may : ['here'];
}
const onlyThisMachine = (db, ticket, remote, runId) => placesOf(db, ticket, remote, runId).every(p => p === 'here');
export const railwayFits = (db, ticket, remote, _longestMs = 0, runId = null) => !!remote && !noRoomHold(db) && placesOf(db, ticket, remote, runId).includes('cells');
// The words of a run that waits for a place, from the same rule: the places left to it, and why the last place failed. null: it failed nowhere.
export function placeWhy(db, ticket, remote, runId = null) {
  const last = failedAt(db, runId).at(-1);
  if (!remote || !last || SIDE_JOBS.has(ticket?.job) || (HERE_JOBS.has(ticket?.job) && onlyThisMachine(db, ticket, remote, runId) && !failedAt(db, runId).some(f => f.at !== 'here'))) return null;
  return `waits for a free slot on ${placesOf(db, ticket, remote, runId).map(p => PLACE_WORDS[p]).join(' or ')}: ${PLACE_WORDS[last.at]} could not run it (${last.why})`;
}

// The burst cells that are up and hold no run. A cell whose last job is still open there (its run ended with the job running,
// adapters/agent/cells.mjs cellJob) takes no job: it is busy until it stops.
function freeCells(db) {
  if (noRoomHold(db)) return [];
  if (noRoomRecheck(db)) return freeCellsAll(db).slice(0, 1);
  return freeCellsAll(db);
}
function freeCellsAll(db) {
  const held = new Set(cells(db).burst.map(r => cellIdOf(placeOf(db, r.id))));
  const free = burstCells(db).filter(c => c.state === 'up' && !c.older && !held.has(c.id) && !jobLeft(db, c.id, null));
  // The cell of a run that waits is given last, so that run finds its own cell again when another one is free.
  const kept = new Set(db.kvKeys(PLACE).filter(k => KEPT.includes(db.run(k.slice(PLACE.length))?.state)).map(k => cellIdOf(db.kv(k)) ?? String(db.kv(k))));
  return [...free.filter(c => !kept.has(c.id)), ...free.filter(c => kept.has(c.id))];
}
export const freeCell = db => freeCells(db)[0] ?? null;

// The run takes the free cell: its place names the cell, the cell is no longer idle, and its end counts as a burst cell's (SLOT). False when no cell is free.
export function takeCell(db, runId) {
  const c = freeCell(db);
  if (!c) return false;
  db.kv(`${PLACE}${runId}`, cellMark(c.id));
  db.kv(`${SLOT}${runId}`, c.id);
  db.kvJson(`${CELL}${c.id}`, { ...c, run: runId, idleSince: null });
  return true;
}

// The tickets whose run holds a burst cell, or keeps its place on one while it waits. Such a run is on Railway, so the planner
// counts it against no machine total (src/router.mjs planState, L.off).
export function onCells(db) {
  const out = new Set();
  for (const key of db.kvKeys(PLACE)) {
    if (cellIdOf(db.kv(key)) === null) continue;
    const r = db.run(key.slice(PLACE.length));
    if (r && KEPT.includes(r.state)) out.add(r.ticket);
  }
  return out;
}

// The host of a place mark, and a run's place taken, kept or freed through the registry (adapters/hosts.mjs).
export const markPlace = (db, key, runId) => markOn(db, key, runId, { takeCell, freeCell });
export const roomOn = (db, key) => roomOnHost(db, key, { takeCell, freeCell });
export { routeOrder, isHome, awayHost, homeKey, farKey, cellsKey, releasePlace };

// The places that are free now, counted once for a whole pass: the function it gives answers the far key, the cells key, the home key, or null
// when no place the rule leaves to this run is up with a free slot, and each place it gives is taken, so the next ticket asked sees one fewer.
// The start plan asks it for every ticket before it gives the ticket a slot (src/router.mjs planState, L.seat): a ticket with no
// place uses no slot of the plan, and the next ticket that has a place is picked.
// The rule (adapters/agent/cells.mjs placesLeft): a Railway cell, then the other machine, then this machine only once the run failed on
// both or the settings hold neither. Up: the other machine is not down and not over its guard (`held`, remoteHold); a Railway cell is
// free only while the logins have room and the cell is of the current build (freeCells). A side job runs here beside the slots and uses
// none. full: the machine total has no slot left for this run (the planner's `over` pick), so only a burst cell takes it.
// caps: { local, remote }, the slots each machine may fill while heat cuts them (src/controller.mjs checkHeat).
// Each function takes the ticket and, for a run placed again, its run id last: a new pick has failed nowhere.
// seat.far(ticket): may it go to the other machine now. seat.wanted: the tickets it gave no place that may take a burst cell.
// The order a new start and a go-on try the places: Railway (the cells key), the Production Mac (the far key), this Mac (the home key).
export const ROUTE_ORDER = routeOrder();
export function seats(db, { remote, total, held = null, caps = {}, onNone = null }) {
  const localLimit = Math.max(0, Math.min(total - (remote?.slots ?? 0), caps["local"] ?? Infinity)), kept = localKeep(db, localLimit);
  // The slots kept for the other kind of run (localKeep): a build or design leaves `kept.build`, a check or review `kept.here`.
  // One proof check or review may start above the heat limit while none works here (aboveCap); `hot` counts the ones this plan gave.
  let hot = 0;
  const above = ticket => HERE_JOBS.has(ticket?.job) && !SIDE_JOBS.has(ticket?.job) && hot === 0 && aboveCap(db, { total, remote, localCap: caps["local"] ?? Infinity });
  const keepOf = ticket => (SIDE_JOBS.has(ticket?.job) ? 0 : HERE_JOBS.has(ticket?.job) ? kept.here : kept.build);
  if (!remote) {
    // With remote slots off every run is local and nothing limits it here, but a slot kept for the other kind is not given away.
    let given = 0;
    const room = ticket => !keepOf(ticket) || cells(db).local.length + given + keepOf(ticket) < localLimit;
    const seatOff = (ticket, full = false) => {
      if (full && above(ticket)) { hot++; given++; return homeKey(); }
      if (full || !room(ticket)) return null;
      if (!SIDE_JOBS.has(ticket?.job)) given++;
      return homeKey();
    };
    return Object.assign(seatOff, { snap: () => ({ [homeKey()]: { up: true, free: null, host: true } }), above, hereLimit: total, could: (ticket, full = false) => (full ? (above(ticket) ? [homeKey()] : []) : !room(ticket) ? [] : [homeKey()]), far: () => false, off: () => null, railway: () => false, only: () => true, why: () => null, places: () => [PLACE_WORDS.here], hold: (kind, full = false) => (full ? null : homeKey()), wanted: 0 });
  }
  const used = cells(db), open = !held && !(Number(db.kv(DOWN) ?? 0) > db.now());
  const free = freeSlots({ remote, total, used, caps, limit: (key, n) => limitOf(db, key, n), freeCells: () => freeCells(db) });
  const home = homeKey(), farK = farKey(), cellK = cellsKey(), keysOf = places => places.flatMap(kindsOf);
  const left = (ticket, runId) => placesOf(db, ticket, remote, runId);
  // The card asks by ticket: with no run id given, the ticket's open run counts, so its failed places are this run's. A pick with no
  // run id is a new run, which has failed nowhere.
  const runOf = ticket => (ticket?.id ? db.runsOf(ticket.id).find(r => ['waiting', 'interrupted', 'running'].includes(r.state))?.id ?? null : null);
  const card = (ticket, runId) => left(ticket, runId ?? runOf(ticket));
  const up = kind => kind !== farK || open;
  const far = (ticket, _ms, runId = null) => open && left(ticket, runId).includes('other');
  // The places that have a free slot that can host the run, in ROUTE_ORDER: the place a run takes is the first of them, and the slot
  // view reads the same list.
  const could = (ticket, full = false, _ms, runId = null) => {
    if (SIDE_JOBS.has(ticket?.job)) return [home]; // it runs here beside the slots and uses none
    const left_ = keysOf(left(ticket, runId));
    return routeOrder().filter(k => left_.includes(k) && up(k) && ((free[k] - (k === home ? keepOf(ticket) : 0) > 0 && (!full || k === cellK)) || (k === home && above(ticket))));
  };
  const seat = (ticket, full = false, _ms, runId = null) => {
    if (SIDE_JOBS.has(ticket?.job)) return home; // it runs here beside the slots and uses none
    const where = could(ticket, full, _ms, runId)[0] ?? null;
    if (where === home && free[home] - keepOf(ticket) <= 0) hot++; // taken above the heat limit
    if (where) free[where]--; else if (railwayFits(db, ticket, remote, 0, runId)) seat.wanted++;
    if (!where && onNone && !HERE_JOBS.has(ticket?.job)) onNone(ticket, free[farK]); // the start pass asks it for a ticket it finds no place for (src/mac-starts.mjs)
    return where;
  };
  // only(ticket): the rule leaves it this machine alone.
  const only = (ticket, _ms, runId = null) => card(ticket, runId)[0] === 'here';
  // hold(kind): the run already has a place (the other machine, or here) and needs a free cell of that kind: the far key, the home key or null. A place on the other machine has no free cell while that machine is held for load (as roomFar reads it).
  const hold = (kind, full = false) => (kind === home && full) || (kind === farK && held) || free[kind] <= 0 ? null : (free[kind]--, kind);
  // off(ticket): the other machine is left to the ticket, but it takes no new run now: { kind: 'down' | 'load', why, until }, else null.
  const off = (ticket, _ms, runId = null) => {
    if (open || !left(ticket, runId).includes('other')) return null;
    const until = Number(db.kv(DOWN) ?? 0);
    return until > db.now() ? { kind: 'down', why: db.kv(DOWN_WHY) || null, until } : { kind: 'load', why: 'its load is past the guard', until: null };
  };
  // railway(ticket): a Railway cell is left to the ticket and none is free.
  const railway = (ticket, _ms, runId = null) => free[cellK] <= 0 && railwayFits(db, ticket, remote, 0, runId);
  // why(ticket, runId): the words of a run that failed on a place and waits for the next (placeWhy). places: the words of the places left.
  const why = (ticket, runId = null) => placeWhy(db, ticket, remote, runId);
  const places = (ticket, runId = null) => card(ticket, runId).map(p => PLACE_WORDS[p]);
  // free now: a place left to it is up and has a free slot.
  const takes = (ticket, runId = null) => !SIDE_JOBS.has(ticket?.job) && keysOf(card(ticket, runId)).some(k => free[k] - (k === home ? keepOf(ticket) : 0) > 0 && up(k));
  // What each place showed at this moment: up, its free slots, and whether the rules leave it to the ticket. Read before the seat is taken.
  const snap = (ticket, runId = null) => { const left_ = keysOf(left(ticket, runId)); return Object.fromEntries(routeOrder().map(k => [k, { up: up(k), free: free[k], host: left_.includes(k) }])); };
  Object.assign(seat, { off, railway, why, places, takes, could, above, snap });
  return Object.assign(seat, { hereLimit: Math.max(0, Math.min(total - remote.slots, caps["local"] ?? Infinity)), far, only, hold, wanted: 0, free, localSlots: free[home], own: used[home].map(x => x.id) });
}

// The place of one run, asked alone: seats() for a single ticket. run: the id of a run placed again (its failed places count).
// placeDecision also gives `could`, the places that had a free slot that could host it, in order: `where` is the first of them.
export function placeDecision(db, ticket, { remote, total, held = null, caps = {}, full = false, run = null }) {
  const seat = seats(db, { remote, total, held, caps });
  const could = seat.could(ticket, full, 0, run), seen = seat.snap(ticket, run);
  return { where: seat(ticket, full, 0, run), could, seen };
}
export function placeRun(db, ticket, opts) {
  return placeDecision(db, ticket, opts).where;
}

// May a run that goes on (a waiting run's resume, an interrupted run's restart) take a local cell now? A new pick asks placeRun; a
// resume asked only the lane plan, which counts the whole total, remote runs and local runs alike: a waiting run came back into a
// full local side while remote cells stood free (seen: 5 local cells of 3, 2026-12-22). Yes with remote slots off, for side work, and for a run placed on the other machine (it keeps its place); otherwise
// only when the rule leaves the run this machine (mayHere: it failed on both other places, or the settings hold neither) and
// while the local cells in use are under the machine total less the remote slots. Over it (the setting was lowered) nothing
// is stopped, and nothing more goes on here until the count is back under. localCap: the local slots heat leaves (src/controller.mjs).
// reserved: the local slots kept for urgent tickets that run only here and stand ahead of this run (src/controller.mjs hereFirst).
export function roomHere(db, run, { remote, total, localCap = Infinity, reserved = 0 }) {
  if (HERE_JOBS.has(run.job) && !isAway(db, run.id)) { const use = hereUse(db, { total, remote, localCap }, run.id); return use.busy < use.limit - use.keep || hotStart(use); }
  if (SIDE_JOBS.has(run.job) || isAway(db, run.id)) return true;
  const limit = Math.max(0, Math.min(total - (remote?.slots ?? 0), localCap)), keep = localKeep(db, limit).build;
  if (!remote) return !keep || cells(db).local.length + keep < limit;
  if (!mayHere(db, run.id, remote)) return false;
  return cells(db).local.length + reserved + keep < limit;
}

// May a run placed on the other machine go on there now? The check a new pick has (seats): a remote cell is free (the slots, less
// the cut of heat: remoteCap) and the other machine is under its guard (held). A run that has no place there is not asked. Live,
// 2026-12-23: waiting and interrupted runs went back to the other machine without it, '4 of 2 remote'.
export function roomFar(db, run, { remote, remoteCap = Infinity, held = null }) {
  if (!remote || SIDE_JOBS.has(run.job) || keyHolding(placeOf(db, run.id)) !== farKey()) return true;
  return !held && cells(db)[farKey()].length < Math.min(limitOf(db, farKey(), remote.slots), remoteCap);
}

// The one way a run gets to work on a cell: a new pick placed here, a waiting run's resume, an interrupted run's restart, a run whose
// job the other machine did not take. In one transaction it asks for a local cell when the run needs one (roomHere), makes the
// move `go` (false: the move was lost) and counts the run on its cell from then on (cells). Each run asked the count by itself
// before, and a run that went on was not counted until its job started: the runs of one pass each took the last free cell (live,
// 2026-12-22: 5 local runs of 3, three within a minute). away: placeRun gave the run a cell on the other machine or a burst cell
// in this pass, so it asks for none here. False: no local cell is free, or the move was lost; nothing is changed.
export function goOn(db, run, at, go, away = false) {
  return db.tx(() => {
    // A run that runs only here asks for a slot of its work stream too, with remote slots on or off. at.L: the layout.
    const here = HERE_JOBS.has(run.job) && !isAway(db, run.id);
    if (here) {
      const t = at.L && db.ticket(run.ticket), lane = (t && board(db, at.L).route(t)) ?? run.lane;
      if (hereWait(hereUse(db, at, run.id), lane)) return false;
    } else if (!away && !roomHere(db, run, at)) return false;
    if (!roomFar(db, run, at)) return false;
    // The places that could host the run, read before it takes its own: recorded with the one it takes (src/route-order.mjs).
    // A fresh start (its run row is not there yet) leaves its own start record (src/controller.mjs): no second, go-on record.
    const fresh = !db.runsOf(run.ticket).some(r => r.id === run.id);
    const t = run.ticket && at.remote && !here && !fresh && !SIDE_JOBS.has(run.job) ? db.ticket(run.ticket) : null;
    // A run that holds a place on the Production Mac or a Railway cell goes on there: only a run held here can move to an earlier place (placedAway), so its one place is that one.
    const heldKey = !away && t ? keyHolding(placeOf(db, run.id) ?? null) : null, heldKind = awayHost(heldKey) ? heldKey : null;
    const seen = t && !heldKind ? seats(db, { remote: at.remote, total: at.total, held: at.held ?? null, caps: { local: at.localCap, remote: at.remoteCap } }).snap(t, run.id) : {};
    const could = t ? (heldKind ? [heldKind] : seats(db, { remote: at.remote, total: at.total, held: at.held ?? null, caps: { local: at.localCap, remote: at.remoteCap } }).could(t, false, 0, run.id)) : null;
    if (!go()) return false;
    // The kind that took a local slot last: with one local slot the two kinds take turns (localKeep).
    if (!SIDE_JOBS.has(run.job) && !away && !isAway(db, run.id) && db.kv(HERE_LAST) !== (here ? 'here' : 'build')) db.kv(HERE_LAST, here ? 'here' : 'build');
    if (t) {
      // The place the run holds, not the argument: a run that goes on in its own place (a resume on the Production Mac or on a cell) took no slot here.
      // A run placed away in this pass has its place written only after this move: `away` names it (the far key or the cells key), so the record is no false skip.
      const placed = awayHost(away) ? away : placeOf(db, run.id);
      try { db.routeStart({ run: run.id, ticket: run.ticket, kind: 'go-on', took: awayHost(placed) ? placed : keyHolding(placed ?? null), could: JSON.stringify(could), seen: JSON.stringify(seen) }); } catch { /* the record never stops a run */ }
    }
    if (at.remote || here || SIDE_JOBS.has(run.job)) db.kv(`${GOES}${run.id}`, db.now());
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
  const downUntil = Number(db.kv(DOWN) ?? 0), full = db.kvJson(DOWN_FULL);
  const slots = remote ? limitOf(db, farKey(), remote.slots) : 0;
  const byId = new Map(used.burst.map(r => [cellIdOf(placeOf(db, r.id)), r]));
  const third = () => burstCells(db).filter(c => c.state === 'up' || c.state === 'starting').map(c => ({ cell: c.id, state: c.state, commit: c.ref ?? null, latest: c.ref ? !c.older && !c.behind : null, run: byId.has(c.id) ? one(byId.get(c.id)) : null }));
  // keptHere and pinned stay, always empty: nothing pins a ticket to this machine, and a Mac cell's start check reads that the field is there.
  return { keptHere: {}, pinned: {}, side: { limit: side, runs: sideRuns(db).map(r => ({ ...one(r), job: r.job })) }, local: row(used["local"], remote ? Math.max(0, total - remote.slots) : total), remote: remote ? row(used.remote, Math.max(slots, used.remote.length)) : [], ...(remote && downUntil > db.now() ? { remoteDownUntil: downUntil, remoteDownReason: db.kv(DOWN_WHY), ...(full?.until === downUntil && { remoteFull: full.words }) } : {}), ...(remote && held && { remoteHeldFor: held }),
    ...(burst && { burst: openBurst(db), burstCells: third(), limits: { [farKey()]: slots, [cellsKey()]: Math.min(burst.maxCells, limitOf(db, cellsKey(), burst.cells)), maxCells: burst.maxCells } }),
    ...(noRoom && { burstNoRoomUntil: noRoom.until, burstNoRoomReason: `every Claude login of the Railway cells is near its limit, so no cell starts and no job goes there until ${noRoom.reset ? 'a login limit resets' : 'the next recheck with one cell'} (${clock(noRoom.until, { now: db.now() })}): ${noRoom.why}` }),
    ...(hold && { burstHeldUntil: hold.until, burstHeldReason: hold.why }) };
}
