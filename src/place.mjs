// Where a new run's agent steps go when remote slots are on (adapters.agent.remoteSlots, adapters/agent/remote.mjs): the other
// machine, a burst cell, this one, or nowhere yet. A ticket of a repository the settings list goes to the other machine while it has a free
// remote slot, and so does a run with no repository when the settings name a home repository; when those slots are full a ticket of a
// listed repository takes a free burst cell (a Railway instance, adapters/agent/railway.mjs); every other run needs a free local slot
// (the machine total less the remote slots). With remote slots off every run is local and nothing here limits it.
import { workingRuns } from './router.mjs';
import { PLACE, DOWN, HERE } from '../adapters/agent/remote.mjs';
import { openBurst, SIDE_JOBS, CELL, LIMIT, LOST, FAR } from './burst.mjs';

export { SIDE_JOBS };
const KEPT = ['running', 'waiting', 'interrupted', 'cancelling']; // a run in one of these may go on: its place stays

// The cell limits the owner set in the app (PUT /api/cells/limits), else the settings: remoteSlots.slots and burst.cells. Read on
// every placement, so a change applies with no restart; a lower limit starts nothing new and lets running work finish.
export const limitOf = (db, kind, fallback) => { const v = db.kv(`${LIMIT}${kind}`); return v === null ? fallback : Number(v); };

// The burst cells (adapters/agent/railway.mjs) the engine knows, each { id, state, url, startedAt, upAt, idleSince, run }.
export const burstCells = db => db.kvKeys(CELL).map(k => { try { return JSON.parse(db.kv(k)); } catch { return null; } }).filter(Boolean);
const placeOf = (db, id) => db.kv(`${PLACE}${id}`);

// The runs that hold a cell now: { remote: [run], burst: [run], local: [run] }. A place of a run that has ended is dropped.
export function cells(db) {
  const working = workingRuns(db).filter(r => !SIDE_JOBS.has(r.job)), open = new Set(working.map(r => r.id)), far = new Set();
  for (const key of db.kvKeys(PLACE)) {
    const id = key.slice(PLACE.length);
    if (open.has(id)) far.add(id);
    else if (!KEPT.includes(db.run(id)?.state)) db.kvDelete(key);
  }
  const on = r => String(placeOf(db, r.id)).startsWith('burst:');
  return { remote: working.filter(r => far.has(r.id) && !on(r)), burst: working.filter(r => far.has(r.id) && on(r)), local: working.filter(r => !far.has(r.id)) };
}

// May this ticket run on the other machine's kind of cell at all: no side job, not held here, its repository listed.
const farOk = (db, ticket) => !SIDE_JOBS.has(ticket?.job) && db.kv(`${HERE}${ticket?.id}`) === null;
// A ticket that may take a burst cell: its repository is in remoteSlots.repos (a run with no repository never does).
export const burstOk = (db, ticket, remote) => !!remote && farOk(db, ticket) && !!ticket?.repo && remote.repos.includes(ticket.repo);

// A burst cell that is up and holds no run, or null.
export function freeCell(db) {
  const held = new Set(cells(db).burst.map(r => String(placeOf(db, r.id)).slice('burst:'.length)));
  return burstCells(db).find(c => c.state === 'up' && !held.has(c.id)) ?? null;
}

// The run takes the free cell: its place names the cell, and the cell is no longer idle. False when no cell is free.
export function takeCell(db, runId) {
  const c = freeCell(db);
  if (!c) return false;
  db.kv(`${PLACE}${runId}`, `burst:${c.id}`);
  db.kv(`${CELL}${c.id}`, JSON.stringify({ ...c, run: runId, idleSince: null }));
  return true;
}

// 'remote', 'burst', 'local', or null when no cell of the kind this ticket may take is free. A ticket whose step the other machine
// could not run (HERE, adapters/agent/cli.mjs) stays here. A side job never takes a remote or burst cell.
export function placeRun(db, ticket, { remote, total }) {
  if (!remote) return 'local';
  const used = cells(db);
  const down = Number(db.kv(DOWN) ?? 0) > db.now();
  if (!down && farOk(db, ticket) && (remote.repos.includes(ticket?.repo) || (!ticket?.repo && remote.home)) && used.remote.length < limitOf(db, 'remote', remote.slots)) return 'remote';
  if (burstOk(db, ticket, remote) && freeCell(db)) return 'burst';
  return used.local.length < Math.max(0, total - remote.slots) ? 'local' : null;
}

// May a run that goes on (a waiting run's resume, an interrupted run's restart) take a local cell now? A new pick asks placeRun; a
// resume asked only the lane plan, which counts the whole total, remote runs and local runs alike: a waiting run came back into a
// full local side while remote cells stood free (seen: 5 local cells of 3, 2026-12-22). Yes with remote slots off, for side work, and for a run placed on the other machine (it keeps its place); otherwise
// only while the local cells in use are under the machine total less the remote slots. Over it (the setting was lowered) nothing
// is stopped, and nothing more goes on here until the count is back under.
export function roomHere(db, run, { remote, total }) {
  if (!remote || SIDE_JOBS.has(run.job) || db.kv(`${PLACE}${run.id}`) !== null) return true;
  return cells(db).local.length < Math.max(0, total - remote.slots);
}

// The cells as a person reads them (GET /api/cells): each cell is free or holds one run, with the step that run is in. With a
// burst block (src/burst.mjs) it also gives the open burst, or null, the third row `burstCells` (each cell that is up or starting,
// with its run or null) and the limits the owner may change.
export function cellView(db, { remote, total, burst = null }) {
  const used = cells(db);
  const one = r => { const t = db.ticket(r.ticket); return { run: r.id, ticket: r.ticket, title: t?.title ?? null, repo: t?.repo ?? null, lane: r.lane ?? null, step: db.runSteps(r.id).filter(s => s.state === 'running').at(-1)?.id ?? null, since: r.started ?? null }; };
  const row = (runs, n) => [...runs.map(one), ...Array.from({ length: Math.max(0, n - runs.length) }, () => null)];
  const downUntil = Number(db.kv(DOWN) ?? 0);
  const slots = remote ? limitOf(db, 'remote', remote.slots) : 0;
  const byId = new Map(used.burst.map(r => [String(placeOf(db, r.id)).slice('burst:'.length), r]));
  const third = () => burstCells(db).filter(c => c.state === 'up' || c.state === 'starting').map(c => ({ cell: c.id, state: c.state, run: byId.has(c.id) ? one(byId.get(c.id)) : null }));
  return { local: row(used.local, remote ? Math.max(0, total - remote.slots) : total), remote: remote ? row(used.remote, Math.max(slots, used.remote.length)) : [], ...(remote && downUntil > db.now() ? { remoteDownUntil: downUntil } : {}),
    ...(burst && { burst: openBurst(db), burstCells: third(), limits: { remote: slots, burst: Math.min(burst.maxCells, limitOf(db, 'burst', burst.cells)), maxCells: burst.maxCells } }) };
}

// A step on the other machine or a burst cell that must go back to the queue, or null when the fault `e` is the step's own: the job
// was not taken (remoteDown), or its burst cell went down while it held the run (LOST, adapters/agent/railway.mjs). The run loses its
// place and is placed again on the next tick (src/controller.mjs). The production host takes no new run for `downSec`; a burst cell
// that did not take the job is not used again. A refused call (exit 2) keeps the ticket here (HERE) and holds nothing else.
export function farLost(db, runId, e, downSec, ticketId = null) {
  const at = String(placeOf(db, runId) ?? ''), lost = db.kv(`${LOST}${runId}`);
  if (!e?.remoteDown && lost === null) return null;
  for (const k of [PLACE, FAR, LOST]) db.kvDelete(`${k}${runId}`);
  // A call the command does not accept (exit 2) is refused again as it is: the ticket's later runs stay here.
  if (e?.refused && lost === null) { if (ticketId) db.kv(`${HERE}${ticketId}`, `its job runner refused the step (${e.refused})`.slice(0, 500)); }
  else if (at.startsWith('burst:')) {
    const c = burstCells(db).find(x => x.id === at.slice('burst:'.length));
    if (c) db.kv(`${CELL}${c.id}`, JSON.stringify({ ...c, state: 'dead', run: null, why: 'it did not take the job' }));
  } else if (lost === null) db.kv(DOWN, db.now() + downSec * 1000);
  return Object.assign(new Error(lost !== null ? `the burst cell ${lost} went down while it held the run: ${e?.message ?? 'no words'}` : e.message), { kind: 'transient', remote: true, retryAt: db.now() });
}
