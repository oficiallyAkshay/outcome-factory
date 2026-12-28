// `outcome-factory slots check --here-only --hours <n>`: one number, the runs that started an agent step on the engine Mac in the last n
// hours although another place could have hosted their ticket (src/place.mjs hostableElsewhere). A ticket that needs a thing only this
// Mac has, a side job, and a run that cannot move (a stay-here or bound mark) count for nothing. 0 when all is well.
import { hostableElsewhere } from './place.mjs';
import { SIDE_JOBS } from './job-kinds.mjs';
import { ENGINE } from './sheets.mjs';
import { staysHere } from '../adapters/agent/cells.mjs';
import { BOUND } from '../adapters/agent/remote.mjs';

const HOUR_MS = 3600_000;
export function checkHereOnly(db, { hours, remote, now = db.now() }) {
  if (!remote) return 0;
  const since = now - hours * HOUR_MS, seen = new Set();
  for (const t of db.triesSince(since)) {
    if (t.machine !== ENGINE || !(t.start >= since) || seen.has(t.run)) continue;
    const run = db.run(t.run), ticket = run?.ticket ? db.ticket(run.ticket) : null;
    if (!ticket || SIDE_JOBS.has(ticket.job) || staysHere(db, t.run) || db.kv(`${BOUND}${t.run}`) !== null || !run) continue;
    if (hostableElsewhere(db, ticket, remote)) seen.add(t.run);
  }
  return seen.size;
}
