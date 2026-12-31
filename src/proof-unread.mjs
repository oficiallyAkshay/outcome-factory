// An unread proof backs off and files one fix. A proof code cannot read is tried again, but never every few minutes for the same
// cause: each next read waits twice as long as the one before, up to a day (an unread read of a line is kept with a reason `code`,
// and the cause is that code, never the words: src/stage.mjs faultOf only turns the numbers of an old reason with no code into one
// mark). Once every ticket under the line is closed, after UNREAD_FIX_AFTER unread reads in a row for one cause (or a day of them for
// a proof on a daily clock), exactly one open fix ticket names the cause and the machine, also when the cause is the machine and not
// the repository. A cause that clears (clearUnread) makes each line it held due at once.
import { faultOf } from './stage.mjs';
import { OPTION_REFUSED, SOURCE_PENDING } from './option-refused.mjs';
import { writeFix } from './fixes.mjs';
import { recheckOn, lockOn } from './proof-look.mjs';
import { reasonsOf, reasonKey } from './proof-write.mjs';
import { DAY } from './time.mjs';
import { backoff } from './until.mjs';
import { sourceText, fixesDone } from './proof-typed.mjs';
import { ticketsUnder } from './proof-look.mjs';

// A read right after a merge may find the data not landed yet, so two unread reads were too few to call the source broken.
// The fix waits for six reads in a row, or for one day of them on a proof read once a day or slower (UNREAD_FIX_AGE).
export const UNREAD_FIX_AFTER = 6, UNREAD_FIX_AGE = DAY;
// The reason codes of the causes in the machine and its checkouts, not in a repository.
export const MACHINE_CODES = new Set(['other-machine', 'checkout-dirty', 'checkout-behind', 'script-missing', 'option-unreleased']);
// A pending read (the data has not landed yet: `pending: true`, or the cause source-pending) is unread too, but never a cause of its own
// in a run: it neither ends nor restarts the run of another cause.
const unreadOf = c => c.unread === true || typeof c.unread === 'string' || c.pending === true;
export const causeOf = c => c.code ?? (OPTION_REFUSED.test(String(c.reason ?? c.unread)) ? 'option-unreleased' : SOURCE_PENDING.test(String(c.reason ?? c.unread)) ? 'source-pending' : faultOf(c.reason ?? c.unread));
const readOf = ins => ins.filter(c => typeof c.skipped !== 'string' && !c.manual);

// The check-ins of the proof the line has now. A read of a source the proof no longer has says nothing about the new one, so an
// edited proof starts on its own clock and with no unread run. A check-in with no source on it is kept.
// When the interval of the line's proof was last changed, or -Infinity.
export const triggerEditAt = l => Math.max(-Infinity, ...(l.edits ?? []).filter(e => e.changes?.some(c => c.field === 'trigger')).map(e => e.at));
export const ownReads = (l, ins) => {
  const now = l.proof?.source ? sourceText(l.proof) : null, kept = now ? ins.filter(c => !c.source || c.source === now) : ins;
  // A changed interval starts the wait again: a read made before the newest edit of the trigger says nothing about the new one.
  const since = triggerEditAt(l);
  return Number.isFinite(since) ? kept.filter(c => !((Number.isFinite(c.began) ? c.began : c.made) < since)) : kept;
};

const pendingOf = c => c.pending === true || causeOf(c) === 'source-pending';
const atOf = c => (Number.isFinite(c.began) ? c.began : c.made);
// The newest run of unread check-ins that share one cause: { cause, n, last, first } (last: when the newest was read, first: when the
// oldest was), or null. Pending reads count in the run of any cause; a run of pending reads only has the cause source-pending.
export function unreadRun(ins) {
  const list = readOf(ins);
  let n = 0, cause = null, last = null, first = null;
  for (let i = list.length - 1; i >= 0 && unreadOf(list[i]); i--) {
    if (!pendingOf(list[i])) {
      const c = causeOf(list[i]);
      if (cause != null && c !== cause) break;
      cause = c;
    }
    n += 1;
    last ??= atOf(list[i]);
    first = atOf(list[i]);
  }
  return n ? { cause: cause ?? 'source-pending', n, last, first } : null;
}

// Why the proof line l has now gives no number: the words of its newest reading, or null when that reading gave a value.
export function noNumber(l, ins) {
  const last = readOf(ownReads(l, ins)).at(-1);
  if (!last) return 'no check-in yet';
  return unreadOf(last) || last.value == null ? String(last.reason ?? (typeof last.unread === 'string' ? last.unread : 'its last reading gave no value')).slice(0, 500) : null;
}

// A proof's clock period in ms, or null (an event proof): the same reading of the trigger as src/proof-schedule.mjs triggerOf, which
// imports this file, so it is read here.
const UNIT = { minute: 60_000, hour: 3_600_000, day: DAY };
export function periodOf(l) {
  const t = l.proof?.trigger;
  if (t?.type !== 'clock') return null;
  return 'every' in t ? t.every * (UNIT[String(t.unit).replace(/s$/, '')] ?? 0) || null : (t.day ? 7 : 1) * DAY;
}

// Whether an unread run is long enough for its fix: UNREAD_FIX_AFTER reads, or, on a proof read once a day or slower, a run one day old.
export const runDue = (u, period, now) => u.n >= UNREAD_FIX_AFTER || (period != null && period >= DAY && u.n >= 2 && now - u.first >= UNREAD_FIX_AGE);

// The earliest time a Clock line with an unread run is read again: twice the wait of the read before it, never past a day (a clock
// longer than a day is kept). It starts one step above the shared backoff (the first unread read already waits twice the period) on
// purpose: tests/proof-unread-backoff.test.mjs pins it. Null when the line has no unread run or no clock.
export function backoffAt(ins, period) {
  const run = unreadRun(ins);
  if (!run || !period) return null;
  return run.last + Math.max(period, backoff(run.n + 1, period, DAY));
}

// Why a backed-off line's next read is later than its interval, in words for its card; null when the line is not backed off.
export function backoffWhy(ins, period) {
  const run = unreadRun(ins);
  return run && period && backoffAt(ins, period) > run.last + period ? `Backed off: unread ${run.n} times in a row (${run.cause}), so each read waits twice as long as the one before, up to a day.` : null;
}

// The cause is gone (a checkout moved, a script landed): each line whose newest unread cause it is is read again at once.
// No cause: every unread line is due at once (a new engine copy may read what an older one could not).
// `cause` may be a list: the lines are walked once for all of them.
export function clearUnread(db, cause) {
  const causes = cause === undefined ? null : new Set([cause].flat());
  for (const [outcome, lines] of db.proofLines()) for (const l of lines) {
    const run = l.proof && unreadRun(db.checkIns(outcome, l.line));
    if (run && (!causes || causes.has(run.cause))) recheckOn(db, outcome, l);
  }
}

// A new engine copy may read what the older one could not (a command it mangled, an option it refused): every command line in an unread run
// is read again at once, whatever its cause. A cause of another source type is the repository's or the machine's, not the engine's copy.
export function clearUnreadCommands(db) {
  for (const [outcome, lines] of db.proofLines()) for (const l of lines) {
    if (l.proof?.source?.type === 'command' && unreadRun(db.checkIns(outcome, l.line))) recheckOn(db, outcome, l);
  }
}

// The reason code that is one cause for the whole board: its fix covers every outcome and line (src/fixes.mjs unread).
export const BOARD_CAUSE = 'no-selector';
const COVERS = id => `proofunread:covers:${id}`;
// A reason of the outcome names the proof's source type or the selector it lacks (the same rule as the proof audit's judged numbers).
export const names = (reason, p) => [p.source.type, 'select', 'selector'].some(w => new RegExp(`(?<![\\w-])${w}(?![\\w-])`, 'i').test(reason));
// Why a line stays without a selector, or null: the reason its outcome records for it, when it names the source type or the selector.
export function stayReason(db, outcome, l, p = l.proof) {
  const reason = reasonsOf(db, outcome).get(reasonKey(l.text)) ?? '';
  return reason && p?.source && names(reason, p) ? reason : null;
}
// The lines one board-wide fix covers: [{ outcome, line, text }], kept with the ticket.
export const coversOf = (db, id) => (db.kvJson(COVERS(id)) ?? []);
const coverLine = (o, l) => `- ${o} line ${l.line}: ${String(l.text ?? '').split('\n')[0].slice(0, 120)}`;

// A pending run files on the same count or day as any other (runDue). A measurement that says its share ("only N of M yet") rose over
// the last PENDING_STALL_READS reads is still a wait and files nothing; a pending read with no share is stalled.
export const PENDING_STALL_READS = 4;
export function pendingStalled(ins, u = unreadRun(ins)) {
  if (!u || u.cause !== 'source-pending') return false;
  const shares = readOf(ins).slice(-PENDING_STALL_READS).map(c => Number(/\bonly (\d+) of \d+/i.exec(String(c.reason ?? c.unread))?.[1]));
  return !(shares.length >= 2 && shares.every(Number.isFinite) && shares.at(-1) > shares[0]);
}

// A finished fix that did not help: after one, the proof check looks at the line with the earlier results and files no copy; after
// two for one line and cause, one redesign ticket stays open in place of a third plain fix. A source that gave a value since, or a new
// cause, starts fresh. Finished fixes are counted from the board (title, or the filing record), so the loops that exist now stop too.
export const FIX_AFTER = 2;
const FIXES = (o, n) => `proofunread:fixes:${o}:${n}`, REVIEW = (o, n) => `proofunread:review:${o}:${n}`, REVIEWED = (o, n) => `proofunread:reviewed:${o}:${n}`;
const UNREAD_TITLE = /^(?:Fix|Redesign at the cause): .*: its source cannot be read on /;
export const noteFix = (db, outcome, l, id, cause) => { const k = FIXES(outcome, l.line), have = db.kvJson(k) ?? []; if (!have.some(x => x.id === id)) db.kvJson(k, [...have, { id, cause }]); };
// The finished fixes of this line and cause since the source last gave a value: [{ id, title, at }].
export function finishedFixes(db, outcome, l, cause, ins) {
  const kept = new Map((db.kvJson(FIXES(outcome, l.line)) ?? []).map(x => [x.id, x.cause]));
  const good = Math.max(-Infinity, ...ins.filter(c => c.unread !== true && c.value != null && !c.manual).map(atOf));
  return fixesDone(ticketsUnder(db, outcome, l.line), l.line).filter(t => (kept.has(t.id) || UNREAD_TITLE.test(t.title ?? '')) && (kept.get(t.id) ?? cause) === cause && (t.updated ?? 0) > good)
    .map(t => ({ id: t.id, title: t.title ?? '', at: t.updated ?? 0 }));
}
// The earlier fixes the proof check is given for a line it must look at again (src/proof-why.mjs redOf); read once.
export function takeReview(db, outcome, l) {
  const k = REVIEW(outcome, l.line), r = db.kvJson(k);
  if (r) db.kvDelete(k);
  return r ?? null;
}

// Once every ticket under the line is closed and the run is due (runDue): one open fix ticket for the cause and the machine, filed
// under the outcome. Returns its id or null (the run is shorter, a ticket under the line is open, or the line is not under an open check).
export async function fileUnreadFix(db, adapters, outcome, l, run, machine, into = null) {
  const ins = ownReads(l, db.checkIns(outcome, l.line)), u = unreadRun(ins);
  if (!u || !runDue(u, periodOf(l), db.now())) return null;
  // A ticket still open under the line may be the one that lands the data: the proof's own clock reads it again after it closes.
  // The fixes the proof check filed itself do not hold it (lockOn holding), so the open fix of this cause is reused.
  if (lockOn(db, outcome, l).holding) return null;
  // A source that is still being measured is a wait while its share rises; when it has not risen over the last reads, it is a fault.
  if (u.cause === 'source-pending' && !pendingStalled(ins, u)) return null;
  const last = readOf(ins).at(-1), machineCause = MACHINE_CODES.has(u.cause);
  // A line whose record says why it stays without a selector waits for its conversion: no fix ticket (its check says so on the line).
  if (u.cause === BOARD_CAUSE && stayReason(db, outcome, l)) return null;
  const done = u.cause === BOARD_CAUSE ? [] : finishedFixes(db, outcome, l, u.cause, ins);
  const redesign = done.length >= FIX_AFTER;
  if (done.length === 1) {
    // One fix ended and the source still fails for the same cause: no copy. The proof check looks at the line once with the result.
    const seen = done.map(x => x.id).join(','), k = REVIEWED(outcome, l.line);
    if (db.kv(k) !== seen) { db.kv(k, seen); db.kvJson(REVIEW(outcome, l.line), { cause: u.cause, reason: String(last.reason ?? last.unread), fixes: done }); }
    return null;
  }
  const board = u.cause === BOARD_CAUSE, covers = board ? [{ outcome, line: l.line, text: String(l.text ?? '').split('\n')[0].slice(0, 120) }] : [];
  const { id, reused } = await writeFix(db, adapters, 'unread', { outcome, l, run, cause: u.cause, machine, machineCause, reason: last.reason ?? String(last.unread), into, board, covers, n: u.n,
    source: l.proof?.source ? sourceText(l.proof) : null, redesign, earlier: done });
  if (!board && !reused) noteFix(db, outcome, l, id, u.cause);
  if (board) {
    // The one board-wide ticket lists the outcomes and lines it covers: a later line joins it with one comment.
    const have = coversOf(db, id);
    if (!have.some(c => c.outcome === outcome && c.line === l.line)) {
      db.kvJson(COVERS(id), [...have, ...covers]);
      if (reused && adapters.tracker?.comment) { try { await adapters.tracker.comment(id, `Also covers:\n${coverLine(outcome, l)}`, `unreadjoin:${id}:${outcome}:${l.line}`); } catch { /* the join stands without the comment */ } }
    }
  }
  return id;
}
