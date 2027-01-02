// One record for each start and each go-on: the place it took and the places that had a free slot that could host it. The order of
// places is ROUTE_ORDER (src/place.mjs seats): Railway, then the Production Mac, then this Mac. Nothing reads the records to decide;
// `outcome-factory slots check --route-order --hours <n>` prints the count of skips: records that took a place while an earlier one
// in the order could have hosted it.
import { ROUTE_ORDER, needsHere } from './place.mjs';
import { farKey, cellsKey, homeKey } from '../adapters/hosts.mjs';
import { failedAt, isLaunchFault, mustHereOf, heldHere } from '../adapters/agent/cells.mjs';
import { DOWN } from '../adapters/agent/remote.mjs';
import { farHas } from './sheets.mjs';
import { kindNeeds } from './job-kinds.mjs';
import { THIS_MAC_NEEDS } from './needs.mjs';
import { ENGINE_MACHINE } from './proof-typed.mjs';

// A kind of job (src/job-kinds.json) that declares a need only this Mac has (board-data, the engine, ...) and that no other place's sheet
// holds can run nowhere else. A review reads the board data, so it is must-here by its kind, not by a ticket id; a report or an audit
// declares no such need, so another place could host it and it is counted until it is routed away. A side job the engine runs for itself
// is exempt by kind in the same way (job-kinds.json `side`). Returns `needs-<name>` or null.
const KIND_HERE = ['board-data', ...THIS_MAC_NEEDS];
// A proof check whose open lines are all read on the engine machine (each names `readOn: "engine Mac"`: a command that reads the engine's
// own board file, log or state) judges a reading that only the engine machine holds, so the check must run where those files are. It is
// exempt by what its ticket's proofs declare, never by a ticket id: a line read `anywhere`, or on another machine, leaves the run counted.
const readsEngineMachine = (db, run) => {
  const r = db.run(run);
  if (r?.job !== 'proof-check') return false;
  const open = db.lines(r.ticket).filter(l => l.proof && !l.removed && l.state !== 'met');
  return open.length > 0 && open.every(l => l.proof.readOn === ENGINE_MACHINE);
};
const mustByKind = (db, run, remote) => {
  const job = db.run(run)?.job;
  if (readsEngineMachine(db, run)) return 'reads-engine-machine';
  const has = farHas(db, remote);
  const n = kindNeeds(job).find(x => KIND_HERE.includes(x) && !(has.other ?? []).includes(x) && !(has.cells ?? []).includes(x));
  return n ? `needs-${n}` : null;
};

// kind: 'start' or 'go-on'. took: a host key. could: the places with a free slot that could host the run.
export function recordRoute(db, { run, ticket, kind, took, could, seen }) {
  return db.routeStart({ run, ticket, kind, took, could: JSON.stringify(could ?? []), seen: JSON.stringify(seen ?? {}) });
}

// A record is a skip when a place earlier in the order than the one it took was among those that could host it. `could` is stored in the
// order of its day, so a record made before the order changed is judged by the order it followed.
// A record whose `could` lists the Production Mac before Railway was made under the order before 2026-12-28 (pull request 2171): it is
// judged by no later order and is never counted. A run counts once, whatever its kinds (a start that took this Mac also leaves a go-on).
const OLD_ORDER = could => could.includes(farKey()) && could.includes(cellsKey()) && could.indexOf(farKey()) < could.indexOf(cellsKey());
export const skipped = row => { const could = JSON.parse(row.could || '[]'); if (OLD_ORDER(could)) return false; const at = ROUTE_ORDER.indexOf(row.took); if (could.includes(row.took)) return could[0] !== row.took; return could.some(k => ROUTE_ORDER.indexOf(k) < at); };
const counted = (db, hours) => { const seen = new Set(); return db.routeRows(hours).filter(r => skipped(r) && !seen.has(r.run) && seen.add(r.run)); };

// A step that starts on this Mac after the Production Mac refused its run leaves one row with the reason, since the run's own list of refusals
// goes with the run. must: the refusal named a thing the Production Mac lacks, so only this Mac could do it. Never throws.
export function noteFall(db, { run, ticket, step, remote }) {
  try {
    const f = remote ? failedAt(db, run).find(x => x.at === 'other') : null;
    if (!f) return false;
    const has = farHas(db, remote).other ?? [];
    return db.fallNote({ run, ticket, step, why: f.why, must: (f.needs ?? []).some(n => !has.includes(n)) || !!needsHere(f.why) });
  } catch { return false; }
}
// The runs that fell to this Mac with no need of it, the first row of each.
// A run with one row that needs this Mac is listed as must-run-here and not counted.
const fallen = (db, hours) => { const rows = db.fallRows(hours), seen = new Set(); return rows.filter(r => !seen.has(r.run) && seen.add(r.run)).map(r => ({ ...r, must: rows.some(x => x.run === r.run && x.must) || !!heldHere(r.why) })); };

// The skips among the records of the last `hours` hours.
export const routeSkips = (db, hours) => counted(db, hours).length;

// The runs that worked on this Mac and need not have: starts and go-ons on this Mac while an earlier place could have hosted them, and runs
// that fell here after the Production Mac refused them for no lack of its own. Each run counts once. `slots check --here-only`.
export const hereSkips = (db, hours, remote) => hereList(db, hours, remote).filter(x => !x.must).length;

// The skips as a list, one entry for each run, with its cause: `launch-fault` (the run failed to launch on an earlier place), `pin` (it
// failed on an earlier place for another reason), `held-read-as-free` (the Production Mac is held or down now), else `stale-free-slot`.
// `slots check --route-order --list`.
export function routeList(db, hours) {
  return counted(db, hours).map(r => {
    const failed = failedAt(db, r.run), held = Number(db.kv(DOWN) ?? 0) > db.now();
    const cause = failed.some(f => isLaunchFault(f)) ? 'launch-fault' : failed.some(f => f.at !== 'here') ? 'pin' : held ? 'held-read-as-free' : 'stale-free-slot';
    return { run: r.run, ticket: r.ticket, kind: r.kind, took: r.took, could: JSON.parse(r.could || '[]'), cause, seen: JSON.parse(r.seen || '{}') };
  });
}

// The counted runs of `slots check --here-only`, one entry for each: ticket, step (the newest step of the run, `-` when it has none), the
// time of the start, the places that could have hosted it and the cause (as routeList). A run whose `could` holds no place before this
// Mac (a step only this Mac can host) is no skip and is not listed.
export function hereList(db, hours, remote) {
  const causes = new Map(routeList(db, hours).map(x => [`${x.run}\u0000${x.kind}`, x.cause]));
  const skips = counted(db, hours).filter(r => r.took === homeKey()).map(r => {
    const steps = db.runSteps(r.run), could = JSON.parse(r.could || '[]');
    const must = mustHereOf(db, r.run, remote) ?? mustByKind(db, r.run, remote);
    return { run: r.run, job: db.run(r.run)?.job ?? '-', machine: r.took, ticket: r.ticket, step: steps.length ? steps[steps.length - 1].id : '-', at: r.at, kind: r.kind, could: could.filter(k => k !== homeKey()), cause: causes.get(`${r.run}\u0000${r.kind}`), seen: JSON.parse(r.seen || '{}'), ...(must ? { must } : {}) };
  });
  const listed = new Set(skips.map(x => x.run));
  return [...skips, ...fallen(db, hours).filter(r => !listed.has(r.run)).map(r => { const byKind = mustByKind(db, r.run, remote); return { run: r.run, job: db.run(r.run)?.job ?? '-', machine: homeKey(), ticket: r.ticket, step: r.step || '-', at: r.at, kind: 'fall', could: [farKey()], cause: r.why, seen: {}, ...(r.must || byKind ? { must: (r.must ? needsHere(r.why) ?? heldHere(r.why) : null) ?? byKind ?? 'needs-this-machine' } : {}) }; })];
}
export const hereLine = x => x.must ? `${x.ticket} ${x.step} ${x.kind} at ${new Date(x.at).toISOString()}: must run here, not counted (${x.must})` : `${x.ticket} ${x.step} ${x.kind} at ${new Date(x.at).toISOString()}: ${x.could.join(' or ') || 'an earlier place'} could host it (${x.cause})`;

// What the other places showed when the run took this Mac: "Railway up, free 0, can host; Production Mac down, ...". A run recorded before
// the snapshot existed has none, and the line says so.
const PLACE_NAME = () => ({ [cellsKey()]: 'Railway', [farKey()]: 'Production Mac' });
export const seenWords = seen => {
  const names = PLACE_NAME(), parts = Object.entries(names).map(([k, n]) => { const s = seen?.[k]; return s ? `${n} ${s.up ? 'up' : 'down'}, ${s.free > 0 ? `free ${s.free}` : 'full'}, ${s.host ? 'able to host' : 'not able to host'}` : null; }).filter(Boolean);
  return parts.length ? parts.join('; ') : 'no slot state recorded';
};
// One line for each counted run, for stderr: the run line and the slot state of the other places.
export const hereDetail = x => `${hereLine(x)} [run ${x.run}; job ${x.job ?? '-'}; machine ${x.machine ?? homeKey()}; step ${x.step}; ${x.must ? `exempt: ${x.must}` : `cause: ${x.cause}`}] [${seenWords(x.seen)}]`;

// The counted runs of a check, as the check-in keeps them (OF_CHECKIN_DETAIL): run, job, machine, step and cause, one entry each.
export const hereCounted = runs => runs.filter(x => !x.must).map(x => ({ run: x.run, job: x.job ?? '-', machine: x.machine ?? homeKey(), step: x.step, cause: x.cause }));
