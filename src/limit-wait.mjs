// How long new pull requests waited for their turn (outcome-factory status --github-limit wait --hours 6 --least 180).
// Pure reading of the limiter's record in the engine database: the minutes that 9 in 10 of the new pull requests asked for in the
// last `hours` waited at most. One still in the queue counts with its wait so far. 999 when fewer than `least` were asked for, or
// when the record has a gap: an ask older than the hour a turn lasts that never went out (its run was lost), or a turn of the
// window from before the first ask was recorded.
export const NO_NUMBER = 999;
import { HOUR } from './time.mjs';
const KIND = 'pr.new', SERVICE = 'github';

export function githubWait(db, { hours = 6, least = 180, now = db.now() } = {}) {
  const since = now - hours * HOUR;
  const asks = db.limitAsks(SERVICE, KIND, 0);
  const inside = asks.filter(a => (a.opened ?? now) >= since);
  const lost = inside.some(a => a.opened == null && now - a.asked > HOUR);
  const first = asks[0]?.asked ?? Infinity;
  const before = db.limitLogs({ service: SERVICE, kind: KIND, event: 'turn', since }).some(x => x.at < first);
  if (inside.length < least || lost || before) return { minutes: NO_NUMBER, count: inside.length, gap: lost || before };
  const waits = inside.map(a => (a.opened ?? now) - a.asked).sort((x, y) => x - y);
  return { minutes: Math.ceil(waits[Math.ceil(waits.length * 0.9) - 1] / 60_000), count: inside.length, gap: false };
}
