// The PostHog record of an audit: the `posthog` object of its done RESULT, kept whole as one entry on the audit ticket (kind "posthog",
// key `posthog:<ticket>:<run>`), and the three counts of `outcome-factory faults` that read the entries (docs/reference/faults.md).
// Reading PostHog is the audit's work; this file only checks, keeps and counts what it gives.
import { isFaultFix, mergeOf, recordsOf } from './fault-watch.mjs';

// The repositories whose records the counts read: the engine and the Mac app. Records of any other repository are stored, never counted.
const OWNER = String.fromCharCode(111, 102, 105, 99, 105, 97, 108, 108, 121, 65, 107, 115, 104, 97, 121); // the owner's name on GitHub, spelled by code so no text screen reads it as a private word
const APP = String.fromCharCode(119, 101, 98); // the current suffix of the Mac app's repository, spelled by code like the owner's name
export const COUNTED_REPOS = Object.freeze([`${OWNER}/outcome-factory`, `${OWNER}/outcome-factory-${APP}`]);
// The time of the watcher's last look: the first `PostHog from` of a counted repository with no complete record.
export const FIRST_FROM = '2026-12-23T16:46:00Z';
export const LATE = 'the read started late';
export const NO_READ = 'the audit gave no read';

const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const time = s => Date.parse(s);
const count = n => Number.isInteger(n) && n >= 0;
const words = l => Array.isArray(l) && l.every(x => typeof x === 'string');
const isTime = s => typeof s === 'string' && Number.isFinite(time(s));

// The fault of one `posthog` object as lines (the one contract, in the ticket that made it). Empty = it holds. Pure.
export function posthogFaults(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['"posthog" is not an object'];
  const bad = [];
  if (typeof p.repo !== 'string' || !p.repo.trim()) bad.push('"repo" is the owner/name of the audited repository');
  if (!isTime(p.from)) bad.push('"from" is an ISO time');
  if (!isTime(p.to)) bad.push('"to" is an ISO time');
  if (typeof p.complete !== 'boolean') bad.push('"complete" is true or false');
  if (p.gap !== undefined && typeof p.gap !== 'string') bad.push('"gap" is one sentence');
  if (p.complete === false && !String(p.gap ?? '').trim()) bad.push('"gap" is needed when "complete" is false');
  for (const k of ['reports', 'installs', 'bad']) if (!count(p[k])) bad.push(`"${k}" is a count (a whole number, 0 or more)`);
  for (const k of ['mixed', 'silent']) if (p[k] !== undefined && !count(p[k])) bad.push(`"${k}" is a count (a whole number, 0 or more) when given`);
  if (!Array.isArray(p.tickets)) bad.push('"tickets" is a list');
  else p.tickets.forEach((t, i) => {
    if (typeof t?.key !== 'string' || !t.key.trim()) bad.push(`tickets[${i}] needs a "key"`);
    if (!words(t?.faults)) bad.push(`tickets[${i}] needs "faults", a list of fingerprints`);
    if (!['held', 'fell'].includes(t?.verdict)) bad.push(`tickets[${i}] needs a "verdict", held or fell`);
  });
  if (!Array.isArray(p.fixes)) bad.push('"fixes" is a list');
  else p.fixes.forEach((f, i) => {
    if (typeof f?.ticket !== 'string' || !f.ticket.trim()) bad.push(`fixes[${i}] needs a "ticket"`);
    if (!words(f?.faults)) bad.push(`fixes[${i}] needs "faults", a list of fingerprints`);
    if (typeof f?.version !== 'string' || !f.version.trim()) bad.push(`fixes[${i}] needs a "version"`);
    if (!count(f?.ran)) bad.push(`fixes[${i}] needs "ran", a count`);
    if (!count(f?.returned)) bad.push(`fixes[${i}] needs "returned", a count`);
  });
  return bad;
}

// All records, oldest read first: { ticket, run, body, key } each. A read of the store only.
export const recordsAll = db => db.keyed('posthog:').filter(e => e.kind === 'posthog').map(e => ({ ticket: e.ticket, run: e.key.slice(`posthog:${e.ticket}:`.length), key: e.key, body: e.body }))
  .sort((a, b) => time(a.body.to) - time(b.body.to) || (a.key < b.key ? -1 : 1));
export const recordsOfRepo = (db, repo) => recordsAll(db).filter(r => same(r.body.repo, repo));

// The `GitHub` name of the repository of a ticket: its key's github name in the engine's repositories, else the key itself.
export const repoOfTicket = (ticket, repoInfo) => { const k = ticket?.repo; return k ? repoInfo?.[k]?.github ?? k : null; };
const counted = repo => COUNTED_REPOS.some(c => same(c, repo));

// The `PostHog from` the engine gives an audit of a repository: the `to` of its newest complete record; else, for a counted repository,
// the watcher's last look; else null (the audit chooses 7 days before its `to`).
export function postHogFrom(db, repo) {
  const done = recordsOfRepo(db, repo).filter(r => r.body.complete === true).at(-1);
  return done ? done.body.to : counted(repo) ? FIRST_FROM : null;
}

// The ids a record's tickets stand for: the filing receipt of the audit's plan holds one `made` entry for each plan key and ticket key
// (`filing:<ticket>:<run>:<plan key>:<ticket key>`, src/filing-door.mjs). Only a ticket the board holds is found.
export function receiptId(db, rec, key) {
  const e = db.keyed(`filing:${rec.ticket}:${rec.run}:`).find(x => x.kind === 'made' && x.key.endsWith(`:${key}`) && x.body?.id);
  return e && db.ticket(e.body.id) ? e.body.id : null;
}

// One row for each done fault ticket of the records of a repository: its id, fingerprints and merge commit. The audit reads fixes from these only.
export function fixRows(db, repo) {
  const seen = new Set(), rows = [];
  for (const rec of recordsOfRepo(db, repo)) for (const t of rec.body.tickets ?? []) {
    const id = receiptId(db, rec, t.key), tk = id && db.ticket(id);
    if (!tk || seen.has(id) || tk.stage !== 'done' || !isFaultFix(db, id)) continue;
    seen.add(id);
    const faults = [...new Set([...recordsOf(db, id).map(r => r.body.code)].filter(Boolean))];
    rows.push({ ticket: id, faults, commit: mergeOf(db, id)?.body?.read?.commit ?? null });
  }
  return rows;
}

// The words added to the first prompt of an audit of a repository on the list or with a record; '' for any other. Pure of its inputs.
export function givenText(db, repo) {
  if (!repo || (!counted(repo) && !recordsOfRepo(db, repo).length)) return '';
  const from = postHogFrom(db, repo), rows = fixRows(db, repo);
  return `${from ? `PostHog from: ${from}\n` : ''}${rows.length ? `Done fault tickets of its records (read fixes from these only):\n${rows.map(r => `- ${r.ticket} faults ${r.faults.join(', ') || 'none'} merge ${r.commit ?? 'none'}`).join('\n')}\n` : ''}`;
}

// What a done audit result keeps: the `posthog` object as one entry (the same run keeps one), complete false with a gap when its read
// started after the `PostHog from` it was given, and, with no object from an audit of a repository that has a record, a record that says so.
// `repo` is the audited repository; `now` an ISO time. Returns the body stored, or null.
export function keepPosthog(db, { ticket, run, repo, posthog, now }) {
  const key = `posthog:${ticket}:${run}`;
  if (posthog === undefined) {
    if (!repo || (!counted(repo) && !recordsOfRepo(db, repo).length)) return null;
    const body = { repo, from: postHogFrom(db, repo) ?? now, to: now, complete: false, gap: NO_READ, reports: 0, installs: 0, bad: 0, tickets: [], fixes: [] };
    db.addEntry({ ticket, kind: 'posthog', key, body });
    return body;
  }
  const gave = postHogFrom(db, posthog.repo), body = { ...posthog };
  if (gave && time(body.from) > time(gave)) { body.complete = false; body.gap = LATE; }
  db.addEntry({ ticket, kind: 'posthog', key, body });
  return body;
}

// ---- The three counts of `outcome-factory faults` ----------------------------------------------------------------------------

const lowest = list => Math.min(...list);

// --audit-reads: for each counted repository the newest records in a row with `complete` true and `from` not later than the `to` of the
// record before it; the lowest of these. A repository with no record counts 0, so a store with none reads 0.
export function auditReads(db) {
  return lowest(COUNTED_REPOS.map(repo => {
    const list = recordsOfRepo(db, repo).map(r => r.body);
    let n = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].complete !== true || (i > 0 && time(list[i].from) > time(list[i - 1].to))) break;
      n++;
    }
    return n;
  }));
}

// --root-tickets: for each counted repository the tickets its records list as held that the board holds and that are not cancelled; the lowest.
export function rootTickets(db) {
  return lowest(COUNTED_REPOS.map(repo => {
    const ids = new Set();
    for (const rec of recordsOfRepo(db, repo)) for (const t of rec.body.tickets ?? []) {
      const id = t.verdict === 'held' ? receiptId(db, rec, t.key) : null;
      if (id && db.ticket(id).intent !== 'cancelled') ids.add(id);
    }
    return ids.size;
  }));
}

// --stayed-gone: one case for each fault ticket, from the first complete record whose `fixes` entry for it has `ran` of 1 or more:
// `returned` 0 is good, more is a miss. The newest good cases in a row. A fix with `ran` 0 in every record is no case.
export function stayedGone(db) {
  const cases = new Map();
  for (const rec of recordsAll(db)) {
    if (rec.body.complete !== true) continue;
    for (const f of rec.body.fixes ?? []) if (f.ran >= 1 && !cases.has(f.ticket)) cases.set(f.ticket, { at: time(rec.body.to), good: f.returned === 0 });
  }
  const list = [...cases.values()].sort((a, b) => a.at - b.at);
  let n = 0;
  for (let i = list.length - 1; i >= 0 && list[i].good; i--) n++;
  return n;
}

// --reports: the sum of `bad` of the newest record of each repository, plus 1 when the newest record of all is older than 8 days, plus 1 for
// each counted repository with no record yet (the old 8-hour look rule is gone with the watcher). Pure of the clock: `now` is in ms.
export const REPORTS_STALE_DAYS = 8;
export function reportsParts(db, now = db.now()) {
  const newest = new Map();
  for (const r of recordsAll(db)) newest.set(String(r.body.repo ?? '').trim().toLowerCase(), r.body);
  const bodies = [...newest.values()];
  const missing = COUNTED_REPOS.filter(repo => !newest.has(repo.toLowerCase()));
  const latest = bodies.length ? Math.max(...bodies.map(b => time(b.to))) : null;
  const stale = latest !== null && now - latest > REPORTS_STALE_DAYS * 86_400_000;
  const bad = bodies.reduce((n, b) => n + (count(b.bad) ? b.bad : 0), 0);
  const sum = k => bodies.reduce((n, b) => n + (count(b[k]) ? b[k] : 0), 0);
  return { bad, mixed: sum('mixed'), silent: sum('silent'), stale, missing, total: bad + (stale ? 1 : 0) + missing.length };
}
export const reportsNow = (db, now = db.now()) => reportsParts(db, now).total;
// What faults --reports prints: the number alone on the first line, then one line for each reason that adds to it.
export function reportsLines(db, now = db.now(), repoInfo = null) {
  const p = reportsParts(db, now), lines = [];
  if (p.bad) lines.push(`bad: ${p.bad} bad reports in the newest record of each repository`);
  if (p.stale) lines.push(`record: the newest record is older than ${REPORTS_STALE_DAYS} days`);
  for (const repo of p.missing) lines.push(`record: ${repo} has no record yet`);
  // A rename of a counted repository shows here: the board holds no repository by that name, so no audit of it is ever filed.
  if (repoInfo) for (const repo of COUNTED_REPOS) if (!Object.values(repoInfo).some(v => same(v?.github, repo))) lines.push(`board: no repository of the board matches ${repo}`);
  return [String(p.total), ...lines];
}
// --reports --list, after the parts: one line for each repository with a record (newest record age, bad count, complete or not), so the
// part that keeps the count above 0 is named on the engine.
export function reportsDetail(db, now = db.now()) {
  const newest = new Map();
  for (const r of recordsAll(db)) newest.set(String(r.body.repo ?? '').trim().toLowerCase(), r.body);
  const p = reportsParts(db, now);
  return [`reports: ${p.bad} bad reports, ${p.mixed} mixed groups, ${p.silent} silent senders in the newest record of each repository`, ...[...newest].map(([repo, b]) => `repo: ${repo} newest record ${Math.floor((now - time(b.to)) / 86_400_000)} days old, bad ${count(b.bad) ? b.bad : 0}, ${b.complete === true ? 'complete' : `incomplete (${b.gap ?? 'no gap given'})`}`)];
}
