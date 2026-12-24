// `outcome-factory stops --moot-waits`: one number for the waits that cannot be trusted to end (docs/reference/stops.md). Read only. The goal is 0.
//   1. waiting runs that name no typed thing (src/thing.mjs);
//   2. waiting runs whose thing has been closed, ended or gone for more than 1 hour (the engine found it gone and the wait did not end);
//   3. waiting runs whose thing has had no successful read in the last 2 hours (a thing of time is never read);
//   4. 1 when the engine's check of waits (src/moot.mjs) did not run in the last 2 hours.
import { thingFault } from './thing.mjs';
import { readOf, CHECK_KEY, HOUR } from './moot.mjs';

export function mootParts(db, now = db.now()) {
  const p = { untyped: 0, gone: 0, unread: 0, idle: 0 };
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id), t = held?.output?.thing;
    if (!held) continue;
    if (!t || thingFault(t)) { p.untyped++; continue; }
    if (t.type === 'time') continue;
    const rec = readOf(db, r.id);
    if (rec?.sig === JSON.stringify(t) && rec.gone != null && rec.gone < now - HOUR) { p.gone++; continue; }
    const last = rec?.sig === JSON.stringify(t) ? rec.ok : null;
    if ((last ?? held.at) < now - 2 * HOUR) p.unread++;
  }
  const ran = Number(db.kv(CHECK_KEY));
  if (!(ran > now - 2 * HOUR)) p.idle = 1;
  return p;
}

export const mootCount = (db, now) => Object.values(mootParts(db, now)).reduce((a, b) => a + b, 0);
