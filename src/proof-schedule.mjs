// The proof scheduler: plain code on the engine's tick that decides when a proof is due, and lists the outcomes with due proofs.
// Starting the session that checks them is not done here; a check that ends calls checkEnded.
//   - Only unlocked proofs of open outcomes count. Open build tickets under a line lock its proof only when its reads cost an agent: a
//     judged-text proof on a clock faster than a day (the engine's one lock rule, src/proof-look.mjs lockOn). Every other proof is read
//     on its clock through open tickets, and the clock keeps the time it was first watched.
//   - Clock: due when its clock time comes, counted from the unlock ("every 2 hours" is due 2, 4, 6 hours after the unlock).
//   - Event: due when its typed event (src/proof-typed.mjs EVENTS) arrives after the proof's last check. The events are what the
//     engine already stores: the tracker's pull (ticket done), GitHub (pull request merged, CI finished, release published), its own
//     runs (run ended) and the two the engine writes here and in src/db.mjs (proof met, report landed). A proof with a lock waits for
//     the later of the two: an event that came while it was locked makes it due at the unlock.
//   - An event proof never checked is also read once, FIRST_AFTER its unlock: the event may have happened before anyone listened.
//   - A proof whose why step filed a build ticket under its line (src/proof-why.mjs) is due at once when that ticket is done.
//   - Any ticket under a line that goes done wakes the line's proof once (wakeDue), also while others under it are open: a read
//     over and above its clock, whose red can file a fix and whose "not landed yet" is pending.
//   - An unmet event proof checked before its lock opened is due once at the unlock, whoever filed the ticket that locked it: read
//     from the stored unlock and last-check times, so a proof locked before this rule is checked too.
//   - An unmet proof whose event cannot come again (a "proof met" the engine already wrote: one event per line) is due once a day
//     after its last check, until it is met. One never checked waits for its event as any other.
//   - An unmet proof whose stored method named a versioned engine folder (src/proof-look.mjs staleMethod) is due once when that
//     method is dropped: on the first tick of an engine that drops it, so it is read again with its own command.
//   - A proof read while its line was locked is due once at the unlock: no reading from before it counts, and its own clock may be hours away.
//   - A check whose run ended with no count (it crashed or was stopped) read nothing: its proofs are due again at once, RETRIES times
//     in a row, then at their own trigger (checkFailed).
//   - A named time makes a proof due once, whatever its trigger (namedDue): the wake a not-yet verdict named (src/proof-why.mjs), and
//     the date a line runs until ("until 2027-03-01"), once it passes. One read answers each, even when that read misses.
//   - One pending check for each outcome: a proof that falls due while its outcome's check is pending adds nothing.
import { ENDED_RUN } from './stage.mjs';
import { EVENTS, DAYS, notLanded } from './proof-typed.mjs';
import { dayGate } from './proof-print.mjs';
import { backoffAt, backoffWhy, ownReads, triggerEditAt } from './proof-unread.mjs';
import { lockOn, recheckDue, rechecked, recheckOn, dropStaleMethod } from './proof-look.mjs';
import { untilOf } from './due.mjs';

export const PROOF_MET = 'proof.met', REPORT_LANDED = 'report.landed';
import { DAY } from './time.mjs';
const PENDING = 'proofsched:pending:', UNLOCK = 'proofsched:unlock:', LAST = 'proofsched:last:';
// The last check at the proof's own clock time: the extra readings between (MAX_GAP) never move that clock.
const FULL = 'proofsched:full:';
const BORN = 'proofsched:born:', HELD = 'proofsched:held:', SHUT = 'proofsched:shut:', TRIES = 'proofsched:tries:', REPOS = 'ghpoll:repos';
export const SKEW = 60_000; // GitHub gives whole seconds, by its own clock
// An event proof never checked is read once this long after it unlocked: its event may have happened before anyone listened.
export const FIRST_AFTER = 30 * 60_000;
// A clock proof slower than an hour is also read once this long after it unlocked, so a new line never waits hours for a number.
export const FIRST_CLOCK = 5 * 60_000;
// No clock proof waits longer than this between check-ins, whatever interval it names.
export const MAX_GAP = DAY;
// The names a proof may call a workflow run by.
export const workflowNames = r => { const file = r.path?.split('/').at(-1).replace(/\.ya?ml$/, ''); return [r.name, file, file && `${file}.yml`].filter(Boolean); };
export const GITHUB_EVENTS = ['pr-merged', 'ci-finished', 'release-published'];
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;
const ENDED = new Set(ENDED_RUN);

// A stored event as a typed event name, or null. A ticket read from the tracker as closed is a ticket done.
export function typedEvent(ev) {
  switch (ev.type) {
    case 'ticket.upsert': return ev.payload?.intent === 'closed' ? 'ticket-done' : null;
    case 'pr.merged': return 'pr-merged';
    case 'check.finished': return 'ci-finished';
    case 'release.published': return 'release-published';
    case PROOF_MET: return 'proof-met';
    case REPORT_LANDED: return 'report-landed';
    case 'note': return 'report-landed'; // a comment: the record a report-landed proof reads is posted
    default: return null;
  }
}

// A line's trigger as { clock: { every, unit, at, day } } or { event, line? }, or null when it has none the scheduler reads.
export function triggerOf(l) {
  const t = l.proof?.trigger;
  if (t?.type === 'clock') return { clock: 'every' in t ? { every: t.every, unit: t.unit.replace(/s$/, ''), at: null, day: null } : { every: t.day ? 7 : 1, unit: 'day', at: t.at, day: t.day ?? null } };
  if (t?.type === 'event') return EVENTS.includes(t.event) ? { event: t.event, ...(t.line ? { line: t.line } : {}) } : null;
  return null;
}
const MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
// The first time after `now` a clock (triggerOf's clock) falls, in UTC: daily and weekly at their HH:MM, every N minutes, hours or
// days from now.
export function nextClock(s, now) {
  if (!s.at) return now + s.every * MS[s.unit];
  const [h, m] = s.at.split(':').map(Number), d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m);
  if (s.day) t += ((DAYS.indexOf(s.day) - new Date(t).getUTCDay() + 7) % 7) * MS.day;
  while (t <= now) t += s.every * MS.day;
  return t;
}

// The first clock time after `after` (the last check, or null), counted from the unlock.
export function clockAt(s, unlock, after = null) {
  if (s.at) return nextClock(s, Math.max(unlock, after ?? -Infinity));
  const step = nextClock(s, 0);
  return unlock + step * (after == null || after < unlock ? 1 : Math.floor((after - unlock) / step) + 1);
}

// When a clock proof is due: its first reading soon after the unlock, then at its clock time, never more than MAX_GAP after the last.
export const clockDue = (s, unlock, last = null, full = last) => {
  const at = clockAt(s, unlock, full);
  if (last != null && last >= unlock) return Math.min(at, last + MAX_GAP);
  return nextClock({ ...s, at: null }, 0) > 3_600_000 ? Math.min(at, unlock + FIRST_CLOCK) : at;
};

// When a Clock line is read next: its clock time (clockDue). A proof an agent reads also waits no sooner than the doubled wait of an
// unread run (src/proof-unread.mjs), since each of its reads is a run. A proof code reads costs nothing to read, so an unread run
// never slows it: it is read again on its own clock, and shows a repaired source at the next clock time.
// A wake read that found the data not landed yet (src/proof-typed.mjs notLanded) is left out, as if it were not made: the proof's own clock picks the
// data up, and one pending read right after a merge must not double its wait.
const codeRead = l => l.proof?.source?.type !== undefined && l.proof.source.type !== 'judged-text'; // as src/proof-read.mjs byCode
const clockReads = (db, outcome, l) => ownReads(l, db.checkIns(outcome, l.line)).filter(c => !notLanded(c));
const clockNext = (db, outcome, l, clock, unlock, last, full) => triggerEditAt(l) > (last ?? -Infinity) ? triggerEditAt(l) : Math.max(clockDue(clock, unlock, last, full), (codeRead(l) ? null : backoffAt(clockReads(db, outcome, l), clock.every * MS[clock.unit])) ?? -Infinity);

// A line is met when it closed, or its proof is met and no build ticket under it is open. A met proof with a ticket open waits at the
// close gate (src/proof-watch.mjs closeMet): it is still read, so a miss sets its count to 0, and it fires no proof-met event. When
// its last ticket is done it is read once at once (recheckOn), because the gate wants one good reading after the last merge.
const met = l => l.state === 'met' || (l.mark?.state === 'met' && !l.mark.lock);
// A closed line whose proof has a clock and a source code reads is read again on its clock until its outcome closes: its chart keeps
// drawing, and its state stays met whatever a later reading shows. An event, a watch-only line and a judged-text source are never read again.
export const reread = l => l.state === 'met' && !!l.proof && !!triggerOf(l)?.clock && l.proof.source?.type !== undefined && l.proof.source.type !== 'judged-text';
const open = (db, id) => { const t = db.ticket(id); return t?.intent === 'open' && t.stage !== 'done'; };
const num = v => (v == null ? null : Number(v));

// The time a line's clock began, kept in the store. Open build tickets never move it: the clock runs on.
function unlockOf(db, outcome, l, now) {
  const key = UNLOCK + lid(outcome, l);
  if (db.kv(key) === null) db.kv(key, String(now));
  return num(db.kv(key));
}

// The repositories line `l`'s proof is about, as the proof names them (an owner/name, or a name of adapters.repos): its source's
// repository, else the GitHub repositories its source links, else those of the build tickets on its line, else the outcome's.
export function proofRepos(db, outcome, l) {
  const source = l.proof?.source ?? {};
  if (source.repo) return [source.repo];
  const linked = [...JSON.stringify(source).matchAll(/github\.com\/([\w.-]+\/[\w-]+(?:\.(?!git\b)[\w-]+)*)/g)].map(m => m[1]);
  if (linked.length) return [...new Set(linked)];
  const kids = db.children(outcome), of = list => [...new Set(list.map(t => t.repo).filter(Boolean))];
  const onLine = of(kids.filter(t => t.line === l.line)), own = of([db.ticket(outcome) ?? {}]);
  return onLine.length ? onLine : own.length ? own : of(kids);
}

// The GitHub repositories' names to their owner/name, as the poller last read them from the config (src/github-poll.mjs).
export const repoNames = db => { try { return (db.kvJson(REPOS) ?? {}); } catch { return {}; } };
export const keepRepoNames = (db, names) => { const next = JSON.stringify(names); if (db.kv(REPOS) !== next) db.kv(REPOS, next); };
function sameRepo(names, want, slug) {
  if (!slug) return false;
  const [a, b] = [want, slug].map(x => x.toLowerCase());
  if (a.includes('/')) return a === b;
  return names[want] ? names[want].toLowerCase() === b : b.split('/')[1] === a;
}

// When the engine first watched line `l`'s proof. A lock never moves it: an event that came while the proof was locked still counts.
export const countingFrom = (db, outcome, l) => num(db.kv(BORN + lid(outcome, l)) ?? l.mark?.since);

// What fromRepo reads of a line, read once at the first event that asks: a line is held against every event since its last check.
const repoFacts = (db, outcome, l) => { let f; return () => (f ??= { born: countingFrom(db, outcome, l), names: repoNames(db), repos: proofRepos(db, outcome, l) }); };

// Whether GitHub event `ev` is the one line `l`'s proof waits for. A release has no ticket, so it is matched by repository; a
// pull request proof by its repository and number; a CI check proof by repository, workflow and branch; else by the outcome's tickets.
function fromRepo(facts, ids, l, ev) {
  const p = ev.payload ?? {}, source = l.proof?.source ?? {}, { born, names, repos } = facts();
  const repo = () => repos.some(r => sameRepo(names, r, p.repo));
  if (p.at != null && born != null && p.at < born - SKEW) return false; // it happened before the proof was first watched
  if (ev.type === 'release.published') return repo();
  if (source.type === 'pull-request' && ev.type === 'pr.merged') return repo() && String(p.number) === String(source.number).replace(/^#/, '');
  if (source.type === 'ci-check' && ev.type === 'check.finished') {
    return repo() && p.branch === source.branch && workflowNames(p).includes(source.workflow);
  }
  return ids.includes(ev.ticket) || (!!source.repo && repo());
}

// Whether an event that wakes line `l`'s trigger `t` arrived after `since`: in the store for the outcome or a ticket under it (a
// GitHub event, by fromRepo), or a run of one of them that ended.
function heard(db, outcome, ids, t, since, l) {
  if (t.event === 'run-ended') { // a proof check's own run never wakes one, nor a waiting run
    const last = db.lastEnds?.();
    return ids.some(id => (last ? last.get(id) > since : db.runsOf(id).some(r => r.job !== 'proof-check' && r.job !== 'waiting' && ENDED.has(r.state) && r.ended > since)));
  }
  const github = GITHUB_EVENTS.includes(t.event), facts = repoFacts(db, outcome, l);
  return db.eventsOf(github ? null : ids, since).some(ev => typedEvent(ev) === t.event
    && (!github || fromRepo(facts, ids, l, ev))
    && (t.event !== 'proof-met' || (ev.ticket === outcome && [ev.payload?.key, String(ev.payload?.line)].includes(t.line))));
}

// Whether GitHub showed nothing that can emit line `l`'s event: no release in its repositories, or no run of its workflow.
function silent(db, outcome, l, event) {
  const source = l.proof?.source ?? {};
  if (event !== 'release-published' && !(event === 'ci-finished' && source.type === 'ci-check')) return false;
  const names = repoNames(db);
  const lists = proofRepos(db, outcome, l).map(want => db.kvJson(`ghpoll:${want.includes('/') ? want : names[want]} ${event}`)?.seen);
  return lists.length > 0 && lists.every(seen => seen && (event === 'release-published' ? !seen.length : !seen.includes(source.workflow)));
}

// Whether line `l`'s event cannot come (again): its "proof met" is already written, or nothing emits it. It is read once a day.
export function spent(db, outcome, l) {
  const t = triggerOf(l);
  if (t?.event === 'proof-met') return heard(db, outcome, [outcome], t, -Infinity, l);
  // A report no one has posted for STUCK_DAYS: the report may already be there, so the line is read once a day instead of never.
  if (t?.event === 'report-landed') {
    const unlock = num(db.kv(UNLOCK + lid(outcome, l))), now = db.now();
    return unlock != null && now - unlock >= STUCK_DAYS * DAY && !heard(db, outcome, [outcome, ...db.children(outcome).map(c => c.id)], t, now - STUCK_DAYS * DAY, l);
  }
  return !!t?.event && silent(db, outcome, l, t.event);
}

// The proof wake. A ticket under a line went done (its mark's `merged` moved past the merge the line last answered): the line's proof is
// read once at once, also while other tickets under the line are still open. A line locked by lockOn stays locked. The read is over and
// above the proof's own clock and never moves it (FULL), so the close gate's one good reading after the last merge never waits for the
// clock, and a red read can reach the why step and file a fix (the pending check's `wake`). Its first read after the merge may find
// the data not landed yet: that reads as pending, never as a miss (src/proof-code-read.mjs readByCode).
// `WOKE` keeps the merge time the wake answered, so one merge wakes the line once; with none kept, the last check stands in for it. A
// line never read needs no wake: its first read comes soon after the unlock whatever its trigger (FIRST_CLOCK, FIRST_AFTER).
const WOKE = 'proofsched:woke:';
const wakeDue = (db, outcome, l, last) => {
  const merged = l.mark?.merged;
  if (last == null || merged == null) return false;
  return merged > (num(db.kv(WOKE + lid(outcome, l))) ?? last);
};

// The named times of a line (src/proof-why.mjs writes NOTYET: { value, until, woke? }; DATED keeps the until date a read answered).
export const NOTYET = 'proofwhy:notyet:';
const DATED = 'proofsched:dated:';
const waitAt = (db, k) => { const w = db.kvJson(NOTYET + k); return w && !w.woke && Number.isFinite(w.until) ? w.until : null; };
const dateAt = (db, k, l) => { const end = untilOf(l.text); return end != null && db.kv(DATED + k) !== String(end) ? end : null; };
// The earliest named time of line `l` not yet answered by a read: { at, due } (due: it is now or past), or null.
export function namedDue(db, outcome, l, now = db.now()) {
  const k = lid(outcome, l), times = [waitAt(db, k), dateAt(db, k, l)].filter(x => x != null);
  if (!times.length) return null;
  const at = Math.min(...times);
  return { at, due: at <= now };
}
// A read took the line's due named times: each is answered once.
function answerNamed(db, outcome, l, now) {
  const k = lid(outcome, l), w = waitAt(db, k), end = dateAt(db, k, l);
  if (w != null && w <= now) db.kvJson(NOTYET + k, { ...db.kvJson(NOTYET + k), woke: true });
  if (end != null && end <= now) db.kv(DATED + k, String(end));
}

const firstDue = (t, unlock, last, now) => !!t.event && t.event !== 'proof-met' && last == null && unlock + FIRST_AFTER <= now;

// When line `l` of `outcome` is checked next, by the scheduler's own rule (scheduleProofs): the one answer GET /api/tickets and
// GET /api/tickets/:id give. Null for a line with no trigger the scheduler reads, a met or locked line, and a closed outcome. Else
// { kind, at, event?, line? }:
//   - running: its outcome's pending check holds the line, or the owner asked to check it (`manual`); `at` is when the check was taken.
//     `phase` says where it is: queued (no run yet), held (`holds` says on what) or running (`started`: when its run began).
//   - due: due now, waiting for its outcome's check; `at` is the clock time it fell due, else now.
//   - clock: `at` is the next clock time, counted from the unlock and the last check (clockAt), so a second read gives the same time.
//   - daily: an event that cannot come again; `at` is a day after the last check.
//   - event: `at` is null; `event` is the event it waits for and `line` the line a proof-met event names.
// `db` is the store or listReads' reader, so a whole list reads the store a fixed number of times.
// What holds a due check the engine could not start (src/controller.mjs startProofChecks), kept per outcome.
export const HELD_ON = 'proofsched:heldon:', HELD_AFTER = 15 * 60_000;
// The wait of each proof check run: from the time its check was taken (the pending record's `at`) to the time its run started, with
// what held it. One record for each run, `proofwait:<run>`; the newest are read by the stats and `outcome-factory proof waits`.
const WAIT = 'proofwait:', WAIT_KEEP = 200;
export function proofWaited(db, d, run, heldOn = null) {
  const started = db.now();
  db.kvJson(WAIT + run, { run, outcome: d.outcome, at: d.at, started, waited_ms: Math.max(0, started - d.at), ...(heldOn ? { held: heldOn } : {}), ...(d.manual ? { manual: true } : {}) });
  for (const k of db.kvKeys(WAIT).map(k => [k, db.kvJson(k).started]).sort((a, b) => b[1] - a[1]).slice(WAIT_KEEP).map(x => x[0])) db.kvDelete(k);
}
// The newest `n` waits, newest first: [{ run, outcome, at, started, waited_ms, held?, manual? }].
export const proofWaits = (db, n = 10) => db.kvKeys(WAIT).map(k => db.kvJson(k)).sort((a, b) => b.started - a.started).slice(0, n);
export function nextCheckOf(db, outcome, l, { lock = lockOn(db, outcome, l), now = db.now() } = {}) {
  const t = triggerOf(l);
  if (!t || (met(l) && !reread(l) && !recheckDue(db, outcome, l)) || (lock.locked && !reread(l)) || !open(db, outcome)) return null;
  const pending = db.kv(PENDING + outcome), p = pending && JSON.parse(pending);
  if (p?.lines?.includes(l.line)) {
    const holds = !p.run && now - p.at > HELD_AFTER ? db.kv(HELD_ON + outcome) : null;
    const phase = holds ? { holds: `waits: ${holds}`, phase: 'held' } : p.run ? { phase: 'running', ...(p.started ? { started: p.started } : {}) } : { phase: 'queued' };
    return { kind: 'running', at: p.at, ...(p.manual ? { manual: true } : {}), ...phase };
  }
  if (reread(l)) {
    const unlock = num(db.kv(UNLOCK + lid(outcome, l))) ?? now, last = num(db.kv(LAST + lid(outcome, l)));
    const at = clockNext(db, outcome, l, t.clock, unlock, last, num(db.kv(FULL + lid(outcome, l))) ?? last);
    return { kind: at <= now ? 'due' : 'clock', at };
  }
  if (askedLines(db, outcome, COUNTED).includes(l.line)) return { kind: 'running', at: now, phase: 'queued' };
  if (askedLines(db, outcome).includes(l.line)) return { kind: 'running', at: now, manual: true, phase: 'queued' };
  const unlock = num(db.kv(UNLOCK + lid(outcome, l))) ?? now, last = num(db.kv(LAST + lid(outcome, l)));
  const ev = t.event ? { event: t.event, ...(t.line ? { line: t.line } : {}) } : {};
  if (!lock.open && recheckDue(db, outcome, l)) return { kind: 'due', at: now, ...ev };
  if (wakeDue(db, outcome, l, last)) return { kind: 'due', at: now, ...ev };
  const named = namedDue(db, outcome, l, now);
  if (named?.due) return { kind: 'due', at: named.at, ...ev };
  if (t.clock) { let at = clockNext(db, outcome, l, t.clock, unlock, last, num(db.kv(FULL + lid(outcome, l))) ?? last);
    // A judged proof read once with no fingerprint is skipped until a day after that read: no run starts sooner (src/proof-print.mjs decideRead).
    if (l.proof?.source?.type === 'judged-text') at = Math.max(at, dayGate(db, outcome, l) ?? -Infinity);
    const why = codeRead(l) ? null : backoffWhy(clockReads(db, outcome, l), t.clock.every * MS[t.clock.unit]);
    if (named && named.at < at) return { kind: 'clock', at: named.at };
    return { kind: at <= now ? 'due' : 'clock', at, ...(why && at > now ? { backoff: why } : {}) }; }
  if (heard(db, outcome, [outcome, ...db.children(outcome).map(c => c.id)], t, last ?? -Infinity, l) || db.kv(HELD + lid(outcome, l)) !== null || (last != null && last < unlock) || firstDue(t, unlock, last, now)) return { kind: 'due', at: now, ...ev };
  if (last != null && spent(db, outcome, l)) { const at = Math.min(last + DAY, named?.at ?? Infinity); return { kind: at <= now ? 'due' : 'daily', at, ...ev }; }
  return { kind: 'event', at: null, ...ev, ...(named ? { wake: named.at } : {}) };
}

// The store reads that nextCheckOf, lockOn and stateOf make, for every line of a whole ticket list: each kind is one read, made the
// first time it is asked, never one for each line. `tickets` is the list (db.tickets()), `lines` its lines by outcome (db.allLines()).
const FEW = 25;
export function listReads(db, tickets, lines) {
  const byId = new Map(tickets.map(t => [t.id, t])), kids = new Map();
  for (const t of tickets) if (t.parent) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
  const PREFIXES = ['proofsched:', 'proofwhy:', 'proofunread:open:', 'proofprint:'];
  let kv, checkIns, events, released, runs, from, done;
  const byPrefix = new Map();
  // A read of every check-in of the board is worth it for many outcomes only; for a few, each line's own are read by their key.
  const few = () => lines.size <= FEW && !!db.checkIns;
  const kvAll = () => (kv ??= new Map(PREFIXES.flatMap(x => [...db.kvPrefixed(x)])));
  const kvOf = name => kvAll().get(name) ?? null;
  // The earliest last check of an event proof: no event before it can wake one (-Infinity when one was never checked).
  const floor = () => (from ??= Math.min(...[...lines].flatMap(([o, ls]) => ls.filter(l => triggerOf(l)?.event).map(l => num(kvOf(LAST + lid(o, l))) ?? -Infinity))));
  const proofIds = () => [...lines].filter(([, ls]) => ls.some(l => l.proof)).flatMap(([o]) => [o, ...(kids.get(o) ?? []).map(c => c.id)]);
  return {
    now: () => db.now(),
    ticket: id => byId.get(id) ?? null,
    children: id => kids.get(id) ?? [],
    kv: name => (PREFIXES.some(x => name.startsWith(x)) ? kvOf(name) : db.kv(name)),
    kvJson: name => { const text = PREFIXES.some(x => name.startsWith(x)) ? kvOf(name) : db.kv(name); if (text == null) return null; try { return JSON.parse(text); } catch { return null; } },
    // The filing records of the proof's own fixes (src/proof-look.mjs ownFixes), from the one read of the whole board.
    // One map for each prefix, shared by every line of the list: a reader does not change it.
    kvPrefixed: prefix => byPrefix.get(prefix) ?? byPrefix.set(prefix, new Map([...kvAll()].filter(([k]) => k.startsWith(prefix)))).get(prefix),
    checkIns: (outcome, line, opts) => { const l = lines.get(outcome)?.find(x => x.line === line); return !l ? [] : few() ? db.checkIns(outcome, line, opts) : (checkIns ??= db.allCheckIns())(outcome, l, opts); },
    eventsOf: (ids, since = -Infinity) => {
      if (db.shared) return db.shared.eventsOf(ids, since); // the store keeps the events by ticket
      if (!ids) return (released ??= db.eventsOf(null, floor())).filter(e => e.at > since);
      const want = new Set(ids);
      return (events ??= db.eventsOf(proofIds(), floor())).filter(e => e.at > since && want.has(e.ticket));
    },
    // The store keeps the last end of each ticket's runs until a run changes, so a list built after a note reads no run (heard).
    ...(db.lastEnds && { lastEnds: () => db.lastEnds() }),
    firstDone: ids => (few() ? db.firstDone(ids) : (done ??= db.firstDone(proofIds()))),
    // Grouped by ticket once: a proof line asks for each ticket under it, and each ask went through every ended run.
    runsOf: id => (runs ??= Map.groupBy(db.endedRunMarks(Number.isFinite(floor()) ? floor() : -1), r => r.ticket)).get(id) ?? [],
  };
}

// The proof-met events this process has written, for each store: events are never deleted (src/db.mjs events_never_deleted), so one
// that is committed stands, and the pass does not write it again on every tick.
const writtenMet = new WeakMap();
const writtenFor = db => writtenMet.get(db) ?? writtenMet.set(db, new Set()).get(db);
// The full check (src/pass-gate.mjs) writes them all again, so nothing rests on the memory of the process for long.
export const forgetMet = db => writtenMet.delete(db);
// One pass, on each tick: a proof-met event for each met line, then each open outcome's due proofs. An outcome with due proofs and no
// pending check gets one. Returns the checks this pass added, [{ outcome, at, lines }].
export function scheduleProofs(db, now = db.now(), { paused = () => false } = {}) {
  const added = [], proofs = db.proofLines(), written = writtenFor(db);
  for (const [outcome, lines] of proofs) {
    if (!open(db, outcome)) continue;
    for (const l of lines) if (met(l) && l.proof) {
      const key = `engine:${PROOF_MET}:${lid(outcome, l)}`;
      if (written.has(key)) continue;
      db.addEvent({ key, source: 'engine', type: PROOF_MET, ticket: outcome, payload: { line: l.line, ...(l.key ? { key: l.key } : {}) } }, { handled: true });
      if (db.inTx?.() === false) written.add(key);
    }
  }
  for (const [outcome, lines] of proofs) {
    if (!open(db, outcome)) continue;
    const kids = db.children(outcome), ids = [outcome, ...kids.map(c => c.id)], due = [];
    for (const l of lines) {
      const t = triggerOf(l);
      if (reread(l)) {
        const k = lid(outcome, l), last = num(db.kv(LAST + k));
        if (clockNext(db, outcome, l, t.clock, unlockOf(db, outcome, l, now), last, num(db.kv(FULL + k)) ?? last) <= now) due.push(l);
        continue;
      }
      if (dropStaleMethod(db, outcome, l) && !met(l)) recheckOn(db, outcome, l);
      if (t && l.state !== 'met' && !l.mark?.lock && l.mark?.state === 'met' && db.kv(SHUT + lid(outcome, l)) !== null) { db.kvDelete(SHUT + lid(outcome, l)); recheckOn(db, outcome, l); }
      if (!t || (met(l) && !recheckDue(db, outcome, l))) continue;
      if (t.event && db.kv(BORN + lid(outcome, l)) === null) db.kv(BORN + lid(outcome, l), String(l.mark?.since ?? now));
      const lock = lockOn(db, outcome, l), unlock = unlockOf(db, outcome, l, now);
      if (lock.open) { if (db.kv(SHUT + lid(outcome, l)) === null) db.kv(SHUT + lid(outcome, l), '1'); }
      else if (db.kv(SHUT + lid(outcome, l)) !== null) { db.kvDelete(SHUT + lid(outcome, l)); recheckOn(db, outcome, l); }
      // A judged-text proof on a clock faster than a day starts no agent while a build ticket under its line is open.
      if (lock.locked) continue;
      const last = num(db.kv(LAST + lid(outcome, l)));
      // An event proof skipped because its stream was off keeps its wake until the stream is live (holdEvent).
      if (db.kv(HELD + lid(outcome, l)) !== null) { if (!paused(db.ticket(outcome))) due.push(l); continue; }
      // A proof whose why step filed a build ticket under its line is checked again as soon as that ticket is done (src/proof-why.mjs).
      // Its "check again at once" waits for the unlock: a reading while locked never clears it.
      if ((!lock.open && recheckDue(db, outcome, l)) || wakeDue(db, outcome, l, last) || namedDue(db, outcome, l, now)?.due || (t.clock ? clockNext(db, outcome, l, t.clock, unlock, last, num(db.kv(FULL + lid(outcome, l))) ?? last) <= now
        : heard(db, outcome, ids, t, last ?? -Infinity, l) || firstDue(t, unlock, last, now) || (last != null && (last < unlock || (last + DAY <= now && spent(db, outcome, l)))))) due.push(l);
    }
    if (!due.length || !(db.kv(PENDING + outcome) === null || waitsOnly(db.kvJson(PENDING + outcome)))) continue;
    db.tx(() => {
      // The lines this check reads first after a merge under them (wakeDue), read before LAST moves: each keeps the merge it answers.
      const wake = due.filter(l => wakeDue(db, outcome, l, num(db.kv(LAST + lid(outcome, l))))).map(l => { db.kv(WOKE + lid(outcome, l), String(l.mark.merged)); return l.line; });
      // The lines read for a named time: a red one reaches why even before its clock time, and each time is answered once.
      const named = due.filter(l => namedDue(db, outcome, l, now)?.due).map(l => { answerNamed(db, outcome, l, now); return l.line; });
      // A clock proof read before its own clock time is an extra reading: it is counted, but never files a fix (src/proof-read.mjs),
      // unless it is a wake read: a red proof after a merge is worth a why.
      const extra = [];
      for (const l of due) {
        const t = triggerOf(l), k = lid(outcome, l), last = num(db.kv(LAST + k)), full = num(db.kv(FULL + k)) ?? last;
        const unlock = num(db.kv(UNLOCK + k));
        if (!t.clock) continue;
        if (!(recheckDue(db, outcome, l) && !lockOn(db, outcome, l).open) && clockAt(t.clock, unlock, full) > now) { extra.push(l.line); db.kv(FULL + k, String(full ?? unlock)); } else db.kv(FULL + k, String(now));
      }
      for (const l of due) { db.kv(LAST + lid(outcome, l), String(now)); db.kvDelete(HELD + lid(outcome, l)); if (!lockOn(db, outcome, l).open) rechecked(db, outcome, l); }
      db.kvJson(PENDING + outcome, { at: now, lines: due.map(l => l.line), ...(extra.length ? { extra } : {}), ...(wake.length ? { wake } : {}), ...(named.length ? { named } : {}) });
      // A line the owner asked to check that fell due here is read by this check and counts as usual.
      for (const prefix of [ASKED, COUNTED]) {
        const left = askedLines(db, outcome, prefix).filter(n => !due.some(l => l.line === n));
        if (left.length) db.kvJson(prefix + outcome, left); else db.kvDelete(prefix + outcome);
      }
    });
    added.push({ outcome, at: now, lines: due.map(l => l.line) });
  }
  // The checks the owner asked for (askCheck) start once their outcome has no pending check: a manual check, whose check-ins never
  // count, moves no schedule and files nothing (src/proof-read.mjs).
  // A check the owner asked for with count (askCheck, count) is read and counted as a scheduled one is: its pending check has no `manual`
  // and says `asked`, so its check-ins carry who asked.
  for (const [prefix, mark] of [[COUNTED, { asked: 'owner' }], [ASKED, { manual: true }]]) {
    for (const k of db.kvKeys(prefix)) {
      const outcome = k.slice(prefix.length), lines = askedLines(db, outcome, prefix);
      if (!open(db, outcome) || !lines.length) { db.kvDelete(k); continue; }
      if (db.kv(PENDING + outcome) !== null) continue;
      db.tx(() => { db.kvJson(PENDING + outcome, { at: now, lines, ...mark }); db.kvDelete(k); });
      added.push({ outcome, at: now, lines, ...mark });
    }
  }
  return added;
}

// The owner asked to check line `line` of `outcome` now (POST /api/tickets/:id/lines/:line/check): it waits here for the next tick.
// A line its outcome's pending check already holds is read by that check, and counts as usual.
const ASKED = 'proofsched:asked:', COUNTED = 'proofsched:asked-count:';
const askedLines = (db, outcome, prefix = ASKED) => db.kvJson(prefix + outcome) ?? [];
// With `count`, the check is read and counted as a scheduled one is. False: the line is already asked to be counted, so a second press adds nothing.
export const askedCounted = (db, outcome) => askedLines(db, outcome, COUNTED);
export function askCheck(db, outcome, line, { count = false } = {}) {
  const p = db.kv(PENDING + outcome), prefix = count ? COUNTED : ASKED;
  if (p && JSON.parse(p).lines?.includes(line)) return true;
  const had = askedLines(db, outcome, prefix);
  if (count && had.includes(line)) return false;
  if (!had.includes(line)) db.kvJson(prefix + outcome, [...had, line]);
  return true;
}

// A skipped check of an event proof: its event is not used up, so it is read once when the stream is live again.
export function holdEvent(db, outcome, l) { if (triggerOf(l)?.event) db.kv(HELD + lid(outcome, l), '1'); }

// An unmet event proof no event has woken for STUCK_DAYS: nothing may ever wake it. One alarm names them.
export const STUCK_DAYS = 3;
export function tellStuckProofs(db, now = db.now(), { paused = () => false } = {}) {
  const found = [], standing = db.alarms().find(a => a.key === 'proofs-stuck');
  for (const [outcome, lines] of db.proofLines()) {
    if (!open(db, outcome)) continue;
    // A paused stream raises nothing new, but a proof already named stays in the standing alarm: dropping it recorded a recovery
    // each time the stream paused and raised the alarm again when it ran.
    const hold = paused(db.ticket(outcome));
    if (hold && !standing) continue;
    const ids = [outcome, ...db.children(outcome).map(c => c.id)];
    for (const l of lines) {
      const t = triggerOf(l), unlock = num(db.kv(UNLOCK + lid(outcome, l)));
      if (!t?.event || met(l) || unlock == null || lockOn(db, outcome, l).open) continue;
      // The age counts from the unlock or the last event that woke the line, never from a daily read of a spent line.
      if (now - unlock < STUCK_DAYS * DAY || heard(db, outcome, ids, t, now - STUCK_DAYS * DAY, l)) continue;
      if (hold && !standing.text.includes(`${outcome} line ${l.line} (`)) continue;
      found.push(`${outcome} line ${l.line} (${t.event}${num(db.kv(LAST + lid(outcome, l))) != null && spent(db, outcome, l) ? ', nothing can emit it' : ''})`);
    }
  }
  const text = found.length ? `No event has woken ${found.length === 1 ? 'this proof' : 'these proofs'} for ${STUCK_DAYS} days: ${found.slice(0, 10).join(', ')}${found.length > 10 ? ` and ${found.length - 10} more` : ''}. Check what each waits for.` : null;
  const had = db.alarms().find(a => a.key === 'proofs-stuck');
  // A changed list or wording updates the standing alarm in place: clearing it first logged a recovery each time and raised it again.
  if (!text) { if (had) db.clearAlarm('proofs-stuck'); }
  else if (had?.text !== text) db.alarm({ key: 'proofs-stuck', text });
}

// The scheduler's output: each outcome with a pending check, [{ outcome, at, lines }], oldest first.
export function dueProofs(db) {
  return db.kvKeys(PENDING).map(k => ({ outcome: k.slice(PENDING.length), ...db.kvJson(k) })).sort((a, b) => a.at - b.at);
}

// A check left pending only so that an agent names what the lines wait on (src/proof-read.mjs readCoded) holds no line and no run: lines that
// fall due replace it, so a live limit read by code is never held back by a full machine.
const waitsOnly = p => !!p && !p.lines?.length && !p.carry && !p.run && !p.manual && !p.asked && !p.live;

// The pending check of an outcome keeps only `lines` (what code read at once is taken out of it), with `more` set on it; no run holds it.
// `carry`: the red proofs code read already, for the run that reads the rest (src/proof-read.mjs readCodeNow).
export function narrowCheck(db, d, lines, more = {}) {
  const { outcome, run, started, ...keep } = d;
  db.kvJson(PENDING + outcome, { ...keep, lines, ...more });
}

// The check of an outcome ended: its proofs may fall due again.
export const checkEnded = (db, outcome) => { db.kvDelete(PENDING + outcome); db.kvDelete(HELD_ON + outcome); };

// The check of an outcome ended with no count: nothing was read, so its proofs are due again at once, RETRIES times in a row.
export const RETRIES = 2;
export function checkFailed(db, d) {
  const tries = num(db.kv(TRIES + d.outcome)) ?? 0;
  db.tx(() => {
    if (tries < RETRIES) {
      db.kv(TRIES + d.outcome, String(tries + 1));
      for (const l of db.lines(d.outcome)) if (d.lines.includes(l.line) && l.proof && !met(l)) {
        recheckOn(db, d.outcome, l);
        // A wake that read nothing is still owed: the try again is the first read after the merge, so it is a wake read too.
        if (d.wake?.includes(l.line) && l.mark?.merged != null) db.kv(WOKE + lid(d.outcome, l), String(l.mark.merged - 1));
      }
    }
    checkEnded(db, d.outcome);
  });
}
// A check that counted clears the tries.
export const checkCounted = (db, outcome) => db.kvDelete(TRIES + outcome);

// The earliest clock time after now of an unlocked, unmet Clock proof of an open outcome with no pending check, or the daily check
// of one whose event cannot come again, for the engine's timer; null when none.
export function proofClockDue(db, now = db.now()) {
  let at = null;
  for (const [outcome, lines] of db.proofLines()) {
    if (!open(db, outcome) || db.kv(PENDING + outcome) !== null) continue;
    for (const l of lines) {
      const t = triggerOf(l), unlock = num(db.kv(UNLOCK + lid(outcome, l))), last = num(db.kv(LAST + lid(outcome, l)));
      if (!t || (met(l) && !reread(l)) || unlock == null) continue;
      const named = met(l) ? null : namedDue(db, outcome, l, now)?.at ?? null;
      if (named != null && named > now && (at == null || named < at)) at = named;
      const next = t.clock ? clockDue(t.clock, unlock, last, num(db.kv(FULL + lid(outcome, l))) ?? last) : last != null ? (spent(db, outcome, l) ? last + DAY : null) : t.event !== 'proof-met' ? unlock + FIRST_AFTER : null;
      if (next == null) continue;
      if (next > now && (at == null || next < at)) at = next;
    }
  }
  return at;
}
