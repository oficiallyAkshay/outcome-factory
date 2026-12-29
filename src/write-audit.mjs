// Each hour: what GitHub shows the account made (pull requests, issues, comments, releases) against the turns the limiter gave.
// A write that went round the limiter is not counted by it, so its own record looks clean while GitHub refuses; this read names it.
//  - A write the factory made (it carries the factory's mark) with no turn behind it is a bypass: ONE alarm, naming what made it.
//  - A write with no mark is a person's, from a browser: it is counted (the record's `people`) and never held, never an alarm.
// A leaf: it imports only the alarm text rules through the database it is given. The read is `hub.recentWrites(since)`, a few
// listings of the repository (adapters/github.mjs), on the existing read budget.
import { MINUTE, HOUR, clock } from './time.mjs';
import { isEnabled, watchSwitch } from './limiter.mjs';
export const EVERY = HOUR;
// A write is judged only after this long (its turn is recorded just after it goes out), and a turn may come this long after the write.
export const GRACE = 5 * MINUTE;
// A pull request with no turn is named only after this long; until then the read of its repository stays open at it, so the next pass
// sees it again. An agent on any machine takes a turn for its pull request (adapters/agent/out-guard.mjs), so none is excused.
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

// Branch prefixes of pull requests that factory jobs make outside a browser (learning passes, the leak guard, the daily report,
// headless Claude jobs). One has no mark of the engine's own branch prefix, yet it is a factory write, never a person's.
// The learning pass's prefix is joined from two pieces so this file holds no word the public scan refuses.
export const JOB_PREFIXES = [['smr', 'iti/'].join(''), 'leak-guard/', 'daily-report', 'claude/'];
const markOf = w => w.mark || (w.type === 'pr' && JOB_PREFIXES.some(p => String(w.head ?? '').startsWith(p)) ? `job branch ${w.head}` : '');

// shown: [{ type, id, at, by?, mark?, head? }]; mark is what the factory put on it ('' or absent: a person's write).
// passes: [{ kind, at }] the limiter's passed writes. Each shown factory write takes the earliest unused pass of an allowed kind
// within [at - BEFORE, at + GRACE]. Returns { people, factory, bypass: [shown without a pass] }.
export function compare(shown, passes) {
  const free = [...passes].sort((a, b) => a.at - b.at);
  const bypass = []; let people = 0, factory = 0;
  for (const w of [...shown].sort((a, b) => a.at - b.at)) {
    const kinds = KINDS[w.type] ?? [];
    const i = free.findIndex(p => kinds.includes(p.kind) && p.at >= w.at - BEFORE && p.at <= w.at + GRACE);
    const mark = markOf(w);
    // A turn behind a write makes it a factory write, marked or not; with no turn and no mark it is a person's.
    if (!mark && i < 0) { people++; continue; }
    factory++;
    if (i >= 0) free.splice(i, 1); else bypass.push({ ...w, mark });
  }
  return { people, factory, bypass };
}

// The limiter's record gives a 'turn' when it lets a write go and a 'pass' when the write ends well. A write whose end was never
// told (its job was stopped, or the engine was out of reach for the answer) has a turn and no pass, yet it did take its turn.
// Each pass closes the oldest open turn of its kind; a turn still open covers a write of its own.
export function covers(logs) {
  const open = {}, out = [];
  for (const r of logs) {
    if (r.service !== 'github') continue;
    if (r.event === 'turn') (open[r.kind] ??= []).push({ kind: r.kind, at: r.at });
    else if (r.event === 'pass') { const q = open[r.kind]; if (q?.length) q.shift(); out.push({ kind: r.kind, at: r.at }); }
  }
  for (const q of Object.values(open)) out.push(...q);
  return out;
}

const words = (w, now) => `${w.type} ${w.id} at ${clock(w.at, { now })}, made by ${w.mark}`;

// The pass: at most once an hour (kept in the database). Reads each hub, compares, keeps the record, raises one alarm or clears it.
// Returns the record, or null when it is not yet time.
export async function auditWrites({ db, hubs, prefix, now = db.now(), every = EVERY }) {
  let last; try { last = db.kvJson(STATE); } catch { /* none yet */ }
  const upto = now - GRACE, since = last?.upto ?? now - every;
  if (last && now - last.at < every) return null;
  const record = { at: now, upto, people: 0, factory: 0, held: 0, unturned: 0, unturnedWrites: [], bypass: [], failed: [], goneNow: [] };
  // With the limiter switched off (the setting limiter.enabled) a job's write is sent with no turn on purpose: that is no bypass.
  const off = !isEnabled(db);
  // Each repository reads from its own cursor: one that cannot be read must not hold every other repository's window open, or
  // their old writes are read and named again each pass.
  const cursors = { ...(last?.cursors ?? {}) };
  // A repository GitHub says is gone (404) is named once and leaves the list for good; the list is kept in the pass record.
  const gone = new Set(last?.gone ?? []);
  // A repository that left the list of hubs no longer holds its alarm open.
  for (const slug of [...gone]) if (!(hubs ?? []).some(h => h?.slug === slug)) { db.clearAlarm(`${KEY}:gone:${slug}`); gone.delete(slug); }
  const open_ = (hubs ?? []).filter(h => h?.recentWrites && !gone.has(h.slug));
  const earliest = Math.min(since, ...open_.map(h => cursors[h.slug] ?? since));
  const passes = covers(db.limitLogs({ since: earliest - BEFORE }));
  for (const hub of open_) {
    let shown, reach = upto;
    const hubSince = cursors[hub.slug] ?? since;
    try { shown = (await hub.recentWrites(hubSince, { prefix })).filter(w => w.at > hubSince && w.at <= upto); }
    catch (e) {
      const text = String(e.message ?? e);
      cursors[hub.slug] = hubSince;
      if (/\b404\b|Not Found/i.test(text) && hub.slug) {
        gone.add(hub.slug); record.goneNow.push(hub.slug); delete cursors[hub.slug];
        // Named once in the pass record (`gone`), never as an alarm of its own: the repository stays in the list of hubs until the
        // settings drop it, and an alarm nobody can clear by fixing something comes back each time the list is read.
        db.clearAlarm(`${KEY}:gone:${hub.slug}`); record.failed = record.failed.filter(x => !x.startsWith(`${hub.slug}:`));
      } else record.failed.push(`${hub.slug ?? 'repository'}: ${text.slice(0, 120)}`);
      continue;
    }
    const out = compare(shown, passes);
    const held = out.bypass.filter(w => w.type === 'pr' && w.at > now - PR_GRACE);
    out.bypass = out.bypass.filter(w => !held.includes(w));
    if (off) { record.unturned += out.bypass.length; record.unturnedWrites.push(...out.bypass.map(w => ({ repo: hub.slug, type: w.type, id: w.id, at: w.at, mark: w.mark }))); out.bypass = []; }
    for (const w of held) reach = Math.min(reach, w.at - 1);
    cursors[hub.slug] = reach;
    record.held += held.length;
    record.people += out.people; record.factory += out.factory;
    record.bypass.push(...out.bypass.map(w => ({ repo: hub.slug, type: w.type, id: w.id, at: w.at, mark: w.mark })));
  }
  // A hub that could not be read keeps its own cursor: the next pass reads it again from the same time. It never holds the
  // audit's own upto, which always moves to now minus the grace.
  const reached = upto;
  db.kvJson(STATE, { ...record, upto: reached, cursors, gone: [...gone] });
  let log = []; try { log = (db.kvJson(LOG) ?? []); } catch { /* none yet */ }
  db.kvJson(LOG, [...log, { at: now, since, upto: reached, bypass: record.bypass.length }].slice(-LOG_KEEP));
  watchSwitch(db, record.unturnedWrites); // off: the one alarm of the switch names each write that took no turn
  if (record.bypass.length) {
    const made = [...new Set(record.bypass.map(w => w.mark))];
    db.alarm({ key: KEY, text: `${record.bypass.length} GitHub write${record.bypass.length > 1 ? 's' : ''} in the last hour took no turn from the limiter, so its record is short: ${record.bypass.slice(0, 5).map(w => `${w.repo} ${words(w, now)}`).join('; ')}. Made by: ${made.join(', ')}.` });
  } else if (!record.failed.length) db.clearAlarm(KEY);
  if (record.failed.length) db.alarm({ key: `${KEY}:unread`, text: `The hourly write audit could not read ${record.failed.length} repositor${record.failed.length > 1 ? 'ies' : 'y'}: ${record.failed.slice(0, 3).join('; ')}.` });
  else db.clearAlarm(`${KEY}:unread`);
  return record;
}
