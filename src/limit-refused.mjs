// How many of the factory's writes GitHub refused in the last hours (outcome-factory status --github-limit refused --hours 6 --least 180).
// Pure reading of the engine database. A refusal is a `refusal` row of the limiter for the github service, of any kind of write.
// 999 when the number cannot be trusted: fewer than `least` new pull requests were opened in the window, a turn of the window is from
// before the first ask was recorded, the hourly comparison of GitHub with the limiter's turns (src/write-audit.mjs) does not cover the
// window or found a write that took no turn (the limiter's record is then short), or something could not be read.
import { LOG, GRACE, EVERY } from './write-audit.mjs';
export const NO_NUMBER = 999;
import { HOUR } from './time.mjs';
import { kvJson } from './kv-json.mjs';
const KIND = 'pr.new', SERVICE = 'github';

export function githubRefused(db, { hours = 6, least = 180, now = db.now() } = {}) {
  const none = count => ({ count: NO_NUMBER, opened: count });
  try {
    const since = now - hours * HOUR;
    const asks = db.limitAsks(SERVICE, KIND, 0);
    const opened = asks.filter(a => a.opened != null && a.opened >= since).length;
    if (opened < least) return none(opened);
    const first = asks[0]?.asked ?? Infinity;
    if (db.limitLogs({ service: SERVICE, kind: KIND, event: 'turn', since }).some(x => x.at < first)) return none(opened);
    // The hourly comparison: its passes join end to end from the start of the window to the last hour, and none named a write with no turn.
    const log = kvJson(db, LOG, []), inside = log.filter(p => p.upto > since);
    if (inside.some(p => p.bypass > 0)) return none(opened);
    let reached = since;
    for (const p of [...log].sort((a, b) => a.at - b.at)) if (p.since <= reached && p.upto > reached) reached = p.upto;
    if (reached < now - GRACE - 2 * EVERY) return none(opened);
    const count = db.limitLogs({ service: SERVICE, event: 'refusal', since }).length;
    return { count, opened };
  } catch { return none(0); }
}
