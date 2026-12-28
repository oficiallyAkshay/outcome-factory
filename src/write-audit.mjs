// Each hour: what GitHub shows the account made (pull requests, issues, comments, releases) against the turns the limiter gave.
// A write that went round the limiter is not counted by it, so its own record looks clean while GitHub refuses; this read names it.
//  - A write the factory made (it carries the factory's mark) with no turn behind it is a bypass: ONE alarm, naming what made it.
//  - A write with no mark is a person's, from a browser: it is counted (the record's `people`) and never held, never an alarm.
// A leaf: it imports only the alarm text rules through the database it is given. The read is `hub.recentWrites(since)`, a few
// listings of the repository (adapters/github.mjs), on the existing read budget.
import { MINUTE, HOUR } from './time.mjs';
import { madeAway } from './pull-record.mjs';
import { ranAway } from './tries.mjs';
import { branchFor, ticketBranch } from '../adapters/agent/worktree.mjs';
export const EVERY = HOUR;
// A write is judged only after this long (its turn is recorded just after it goes out), and a turn may come this long after the write.
export const GRACE = 5 * MINUTE;
// A pull request an agent opened on another machine is recorded as made away when the engine next looks at its landing, which can come
// well after GRACE. A pull request with no turn and no record is named only after this long; until then the read of its repository
// stays open at it, so the next pass sees it again with the record.
export const PR_GRACE = 30 * MINUTE;
const BEFORE = MINUTE; // a turn recorded this much before the time GitHub gives (the clocks differ)
export const KEY = 'engine:write-bypass';
export const STATE = 'writeaudit:last';
// Each pass, kept for two days: { at, since, upto, bypass } (upto is where the next pass reads from, so a failed read does not move it).
export const LOG = 'writeaudit:log';
const LOG_KEEP = 48;

// The limiter kinds that may stand behind a thing GitHub shows.
export const KINDS = {
  pr: ['pr.new'],
  issue: ['issue.create', 'api.post'],
  comment: ['comment', 'issue.comment', 'pr.comment', 'api.post'],
  release: ['release.create', 'api.post'],
};

// shown: [{ type, id, at, by?, mark? }]; mark is what the factory put on it ('' or absent: a person's write).
// passes: [{ kind, at }] the limiter's passed writes. Each shown factory write takes the earliest unused pass of an allowed kind
// within [at - BEFORE, at + GRACE]. Returns { people, factory, bypass: [shown without a pass] }.
export function compare(shown, passes) {
  const free = [...passes].sort((a, b) => a.at - b.at);
  const bypass = []; let people = 0, factory = 0;
  for (const w of [...shown].sort((a, b) => a.at - b.at)) {
    if (!w.mark) { people++; continue; }
    factory++;
    const kinds = KINDS[w.type] ?? [];
    const i = free.findIndex(p => kinds.includes(p.kind) && p.at >= w.at - BEFORE && p.at <= w.at + GRACE);
    if (i >= 0) free.splice(i, 1); else bypass.push(w);
  }
  return { people, factory, bypass };
}

// A pull request an agent opened on another machine whose run the engine never reached the landing of (the agent step ended
// failed, blocked or stopped, or the pull request was merged by the agent) has no record. Its branch still names its ticket (the
// branch is a digest of the ticket id), and that ticket's run held a try on another machine, which took no turn there.
// The map of branches is built once a pass, and only when a pull request needs it.
function awayBranches(db, prefix) {
  let map = null;
  return branch => {
    map ??= new Map(db.tickets().flatMap(t => [[branchFor(t.id, prefix), t.id], [ticketBranch(t.id, 'review/'), t.id]]));
    const id = map.get(branch);
    return !!id && db.runsOf(id).some(r => ranAway(db, r.id));
  };
}

const words = w => `${w.type} ${w.id} at ${new Date(w.at).toISOString().slice(11, 16)} UTC, made by ${w.mark}`;

// The pass: at most once an hour (kept in the database). Reads each hub, compares, keeps the record, raises one alarm or clears it.
// Returns the record, or null when it is not yet time.
export async function auditWrites({ db, hubs, prefix, now = db.now(), every = EVERY }) {
  let last; try { last = db.kvJson(STATE); } catch { /* none yet */ }
  const upto = now - GRACE, since = last?.upto ?? now - every;
  if (last && now - last.at < every) return null;
  const record = { at: now, upto, people: 0, factory: 0, away: 0, held: 0, bypass: [], failed: [] };
  // Each repository reads from its own cursor: one that cannot be read must not hold every other repository's window open, or
  // their old writes are read and named again each pass.
  const cursors = { ...(last?.cursors ?? {}) };
  const awayBranch = awayBranches(db, prefix);
  // A repository GitHub says is gone (404) is named once and leaves the list for good; the list is kept in the pass record.
  const gone = new Set(last?.gone ?? []);
  const open_ = (hubs ?? []).filter(h => h?.recentWrites && !gone.has(h.slug));
  const earliest = Math.min(since, ...open_.map(h => cursors[h.slug] ?? since));
  const passes = db.limitLogs({ since: earliest - BEFORE }).filter(r => r.service === 'github' && r.event === 'pass').map(r => ({ kind: r.kind, at: r.at }));
  for (const hub of open_) {
    let shown, reach = upto;
    const hubSince = cursors[hub.slug] ?? since;
    try { shown = (await hub.recentWrites(hubSince, { prefix })).filter(w => w.at > hubSince && w.at <= upto); }
    catch (e) {
      const text = String(e.message ?? e);
      cursors[hub.slug] = hubSince;
      if (/\b404\b|Not Found/i.test(text) && hub.slug) {
        gone.add(hub.slug); delete cursors[hub.slug];
        db.alarm({ key: `${KEY}:gone:${hub.slug}`, text: `${hub.slug} is gone on GitHub (404), so the hourly write audit no longer reads it.` });
      } else record.failed.push(`${hub.slug ?? 'repository'}: ${text.slice(0, 120)}`);
      continue;
    }
    const out = compare(shown, passes);
    // A pull request an agent opened on another machine took no turn there; the engine recorded it when it found it. It is counted, not named.
    const away = out.bypass.filter(w => w.type === 'pr' && (madeAway(db, hub.slug, w.id) || awayBranch(String(w.mark).replace(/^branch /, ''))));
    const held = out.bypass.filter(w => w.type === 'pr' && !away.includes(w) && w.at > now - PR_GRACE);
    out.bypass = out.bypass.filter(w => !away.includes(w) && !held.includes(w));
    for (const w of held) reach = Math.min(reach, w.at - 1);
    cursors[hub.slug] = reach;
    record.held += held.length;
    record.people += out.people; record.factory += out.factory; record.away += away.length;
    record.bypass.push(...out.bypass.map(w => ({ repo: hub.slug, type: w.type, id: w.id, at: w.at, mark: w.mark })));
  }
  // A hub that could not be read keeps its own cursor: the next pass reads it again from the same time. It never holds the
  // audit's own upto, which always moves to now minus the grace.
  const reached = upto;
  db.kvJson(STATE, { ...record, upto: reached, cursors, gone: [...gone] });
  let log = []; try { log = (db.kvJson(LOG) ?? []); } catch { /* none yet */ }
  db.kvJson(LOG, [...log, { at: now, since, upto: reached, bypass: record.bypass.length }].slice(-LOG_KEEP));
  if (record.bypass.length) {
    const made = [...new Set(record.bypass.map(w => w.mark))];
    db.alarm({ key: KEY, text: `${record.bypass.length} GitHub write${record.bypass.length > 1 ? 's' : ''} in the last hour took no turn from the limiter, so its record is short: ${record.bypass.slice(0, 5).map(w => `${w.repo} ${words(w)}`).join('; ')}. Made by: ${made.join(', ')}.` });
  } else if (!record.failed.length) db.clearAlarm(KEY);
  if (record.failed.length) db.alarm({ key: `${KEY}:unread`, text: `The hourly write audit could not read ${record.failed.length} repositor${record.failed.length > 1 ? 'ies' : 'y'}: ${record.failed.slice(0, 3).join('; ')}.` });
  else db.clearAlarm(`${KEY}:unread`);
  return record;
}
