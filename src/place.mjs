// Where a new run's agent steps go when remote slots are on (adapters.agent.remoteSlots, adapters/agent/remote.mjs): the other
// machine, this one, or nowhere yet. A ticket of a repository the settings list goes to the other machine while it has a free
// remote slot, and so does a run with no repository when the settings name a home repository; every other run needs a free local slot (the machine total less the remote slots). With remote slots off every run
// is local and nothing here limits it.
import { workingRuns } from './router.mjs';
import { PLACE, DOWN, HERE } from '../adapters/agent/remote.mjs';
import { openBurst, SIDE_JOBS } from './burst.mjs';

export { SIDE_JOBS };
const KEPT = ['running', 'waiting', 'interrupted', 'cancelling']; // a run in one of these may go on: its place stays

// The runs that hold a cell now: { remote: [run], local: [run] }. A place of a run that has ended is dropped.
export function cells(db) {
  const working = workingRuns(db).filter(r => !SIDE_JOBS.has(r.job)), open = new Set(working.map(r => r.id)), far = new Set();
  for (const key of db.kvKeys(PLACE)) {
    const id = key.slice(PLACE.length);
    if (open.has(id)) far.add(id);
    else if (!KEPT.includes(db.run(id)?.state)) db.kvDelete(key);
  }
  return { remote: working.filter(r => far.has(r.id)), local: working.filter(r => !far.has(r.id)) };
}

// The longest limit, in ms, of the agent steps a runbook holds, those of the runbooks it reaches through workflow steps included
// (src/runner.mjs bundleOf); 0 for none. limitMs: the agent's own limit of a step (adapters/agent/cli.mjs).
export function longestAgentMs(runbook, limitMs) {
  if (!runbook || !limitMs) return 0;
  const books = [runbook, ...Object.values(runbook.children ?? {})];
  return Math.max(0, ...books.flatMap(rb => (rb.steps ?? []).filter(s => s.kind === 'agent').map(s => Number(limitMs(s)) || 0)));
}

// 'remote', 'local', or null when no cell of the kind this ticket may take is free. A ticket whose step the other machine could not
// run (HERE, adapters/agent/cli.mjs) stays here, and so does a run whose longest agent step (longestMs) is longer than the longest
// job the other machine takes: that step runs here, so a remote cell would be held for nothing.
export function placeRun(db, ticket, { remote, total, longestMs = 0 }) {
  if (!remote) return 'local';
  const used = cells(db);
  const down = Number(db.kv(DOWN) ?? 0) > db.now();
  const fits = !(longestMs > remote.timeoutMin * 60_000);
  if (!down && fits && !SIDE_JOBS.has(ticket?.job) && db.kv(`${HERE}${ticket?.id}`) === null && (remote.repos.includes(ticket?.repo) || (!ticket?.repo && remote.home)) && used.remote.length < remote.slots) return 'remote';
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
// burst block (src/burst.mjs) it also gives the open burst, or null.
export function cellView(db, { remote, total, burst = null }) {
  const used = cells(db);
  const one = r => { const t = db.ticket(r.ticket); return { run: r.id, ticket: r.ticket, title: t?.title ?? null, repo: t?.repo ?? null, lane: r.lane ?? null, step: db.runSteps(r.id).filter(s => s.state === 'running').at(-1)?.id ?? null, since: r.started ?? null }; };
  const row = (runs, n) => [...runs.map(one), ...Array.from({ length: Math.max(0, n - runs.length) }, () => null)];
  const downUntil = Number(db.kv(DOWN) ?? 0);
  return { local: row(used.local, remote ? Math.max(0, total - remote.slots) : total), remote: remote ? row(used.remote, remote.slots) : [], ...(remote && downUntil > db.now() ? { remoteDownUntil: downUntil } : {}), ...(burst && { burst: openBurst(db) }) };
}
