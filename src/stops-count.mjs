// `outcome-factory stops --hours N --no-cause`: one number for the stops that name no cause (docs/reference/stops.md). Read only.
// The goal is zero. It reads the records made since the engine first started with this rule (SINCE) in the last N hours (default 24):
//   1. runs that ended cancelled with no listed cause (the list is CAUSES in src/stage.mjs);
//   2. `person` causes with no action record (an entry with key person:<run>);
//   3. blocker questions still open whose blocker has no ended run, or whose latest ended run is not failed (src/unstick.mjs);
//   4. 1 until one run has been cancelled with a listed cause.
import { CAUSES } from './stage.mjs';
import { latestEnded } from './unstick.mjs';

export const SINCE = 'stop-causes-since';
const HOUR = 3_600_000;

// Stored once, when the engine first starts with this rule.
export const markSince = db => { if (db.kv(SINCE) === null) db.kv(SINCE, String(db.now())); };

export function noCauseCount(db, hours = 24) {
  const since = Number(db.kv(SINCE));
  const from = Math.max(since > 0 ? since : 0, db.now() - hours * HOUR);
  const cancelled = db.raw.prepare(`SELECT id, withdrawn_by FROM runs WHERE state='cancelled' AND ended >= ?`).all(from);
  let n = cancelled.filter(r => !CAUSES.includes(r.withdrawn_by)).length;
  n += cancelled.filter(r => r.withdrawn_by === 'person' && !db.raw.prepare(`SELECT 1 FROM entries WHERE key=?`).get(`person:${r.id}`)).length;
  for (const e of db.keyed('unstick:')) {
    if (!e.key.endsWith(':blocker') || e.at < from) continue;
    const round = Number(e.key.split(':').at(-2)), b = e.body.text.split(': ')[1] ?? '';
    if (db.openQuestion(e.ticket)?.round === round && latestEnded(db, b)?.state !== 'failed') n += 1;
  }
  const ever = db.raw.prepare(`SELECT 1 FROM runs WHERE state='cancelled' AND withdrawn_by IN (${CAUSES.map(() => '?').join(',')}) AND ended >= ? LIMIT 1`).get(...CAUSES, since > 0 ? since : 0);
  if (!ever) n += 1;
  return n;
}
