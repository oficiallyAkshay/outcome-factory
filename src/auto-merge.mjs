// Auto-merge of a landing. The engine turns it on for the pull request of a run while its checks run, so GitHub merges it the moment they
// pass and no agent has to act in between. The engine turns it off again when the engine is paused or the run ends any other way
// than done: a stopped ticket merges nothing. One stored map says for which runs it is on: { <run>: { pr, head, ticket, off? } }.
import { hubFor } from './pr-home.mjs';
import { OPEN_RUN } from './stage.mjs';
import { mayLand, needsLook } from './landing.mjs';

const KEY = 'automerge';
const read = db => { try { return JSON.parse(db.meta(KEY) ?? '{}') ?? {}; } catch { return {}; } };
const save = (db, map) => db.meta(KEY, Object.keys(map).length ? JSON.stringify(map) : null);

// Did the engine turn auto-merge on for this run?
export const armedFor = (db, run) => { const a = read(db)[run]; return !!a && !a.refused; };

// Turn it on once for a head. Work for the owner's look waits for his yes. A repository that refuses it (no required check, or the setting is
// off) keeps the older way: the agent merges. A refusal is no fault of the run.
export async function arm(db, { run, ticket, hub, pr, p }) {
  if (!hub?.armMerge || !p?.head || p.refused === 'draft') return false;
  if (needsLook(db, ticket) && !mayLand(db, run)) return false;
  const map = read(db), had = map[run];
  if (had?.pr === pr && (had.head === p.head || (p.armed && !had.refused))) return !had.refused;
  let on = p.armed === true;
  if (!on) try { on = await hub.armMerge(pr, p.head, p.base) === true; } catch (e) { if (e?.retryAt || e?.rateLimited) throw e; }
  // The map is read again: another run may have written it during the call.
  save(db, { ...read(db), [run]: { pr, head: p.head, ticket: ticket.id, ...(!on && { refused: true }) } });
  return on;
}

// Turn it off for each run that no longer lands: every one while the engine is paused, else each that ended. One that cannot be turned
// off stays in the map and is tried again at the next pass.
export async function disarmEnded(db, adapters, { paused = false, log = () => {} } = {}) {
  for (const [run, a] of Object.entries(read(db))) {
    const r = db.run(run), live = !!r && OPEN_RUN.includes(r.state) && r.state !== 'cancelling';
    if (live && !paused) continue;
    if (!a.refused && r?.state !== 'done') {
      try { await hubFor(adapters, db.ticket(a.ticket) ?? { id: a.ticket }, run)?.disarmMerge?.(a.pr); }
      catch (e) { log(`auto-merge of pull request ${a.pr} not turned off: ${e?.message ?? e}`); continue; }
    }
    const map = read(db); delete map[run]; save(db, map);
  }
}
