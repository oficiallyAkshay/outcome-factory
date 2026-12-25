// `outcome-factory stops --hours N --no-cause`: one number for the stops that name no cause (docs/reference/stops.md). Read only.
// The goal is zero. It reads the records made since the engine first started with this rule (SINCE) in the last N hours (default 24):
//   1. runs that ended cancelled with no listed cause (the list is CAUSES in src/stage.mjs);
//   2. `person` causes with no action record (an entry with key person:<run>);
//   3. blocker questions still open whose blocker has no ended run, or whose latest ended run is not failed (src/unstick.mjs);
//   4. 1 until one run has been cancelled with a listed cause.
import { CAUSES } from './stage.mjs';
import { latestEnded } from './unstick.mjs';
import { CLOSES, STOP_CAUSES, isCancelStatus } from './status-write.mjs';
import { HOUR } from './time.mjs';

export const SINCE = 'stop-causes-since';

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

// `outcome-factory stops --canceled`: one number for the Canceled writes and stops the rule of src/status-write.mjs allows none of. It
// reads the records made since the engine first started with this rule (STATUS_SINCE) in the last N hours. The goal is zero:
//   1. Canceled writes with neither a recorded person's cancel (`by`) nor a listed close whose comment was posted first;
//   2. stop comments that say fatal with no fatal finding on the ticket;
//   3. runs cancelled with no cause whose ticket was not parked (no `park:<run>` entry);
//   4. stops with a cause that is not a person, a listed close or a failed run;
//   5. 1 until one ticket stop has been recorded with its cause.
export const STATUS_SINCE = 'status-causes-since';
export const markStatusSince = db => { if (db.kv(STATUS_SINCE) === null) db.kv(STATUS_SINCE, String(db.now())); };

export function canceledCount(db, hours = 24) {
  const since = Number(db.kv(STATUS_SINCE));
  const first = since > 0 ? since : 0, from = Math.max(first, db.now() - hours * HOUR);
  const rows = (kind, at) => db.raw.prepare(`SELECT ticket, key, body FROM entries WHERE kind=? AND at >= ?`).all(kind, at).map(r => ({ ...r, body: JSON.parse(r.body) }));
  let n = 0;
  for (const e of rows('status', from)) {
    const b = e.body;
    if (isCancelStatus(b.status) && !((b.cause === 'person' && b.by) || (CLOSES.includes(b.cause) && b.commented))) n += 1;
  }
  n += rows('stopcomment', from).filter(e => e.body.kind === 'fatal' && !e.body.finding).length;
  n += db.raw.prepare(`SELECT id FROM runs WHERE state='cancelled' AND withdrawn_by IS NULL AND ended >= ?`).all(from)
    .filter(r => !db.raw.prepare(`SELECT 1 FROM entries WHERE key=?`).get(`park:${r.id}`)).length;
  const stops = rows('stage', from).filter(e => e.body.stage === 'stopped');
  n += stops.filter(e => !STOP_CAUSES.includes(e.body.cause)).length;
  if (!rows('stage', first).some(e => e.body.stage === 'stopped' && STOP_CAUSES.includes(e.body.cause))) n += 1;
  return n;
}
