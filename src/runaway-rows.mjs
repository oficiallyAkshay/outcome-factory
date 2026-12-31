// One alarm for a ticket that holds more than RUNAWAY_ROWS rows of one kind (the largest healthy ticket held 204). On 2026-12-30 one
// ticket had collected 18,877 save records (66 MB) and nothing said so for days. One alarm for each ticket and kind, with a text that
// never changes, so more rows raise no more alarms; it clears when the ticket is back under the limit.
export const RUNAWAY_ROWS = 500;
const PREFIX = 'engine:runaway-rows:';

export function runawayPass(db, limit = RUNAWAY_ROWS) {
  const over = db.entryRunaways(limit), keys = new Set();
  for (const { ticket, kind } of over) {
    const key = `engine:runaway-rows:${ticket}:${kind}`; keys.add(key);
    const text = `${ticket} holds more than ${limit} rows of the kind "${kind}": something keeps writing them`;
    if (db.alarms().some(a => a.key === key && a.text === text && a.count > 0)) continue;
    db.alarm({ key: `engine:runaway-rows:${ticket}:${kind}`, ticket, text });
  }
  for (const a of db.alarms()) if (a.key.startsWith(PREFIX) && a.count > 0 && !keys.has(a.key)) db.clearAlarm(a.key);
  return over.length;
}
