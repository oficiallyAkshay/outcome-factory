// What ends a wait. A waiting step names it in one typed field of its output, `until`, and the one writer of steps (src/db.mjs setStep)
// refuses a waiting step without it. The controller's due check and the card's words read only this field (src/controller.mjs,
// src/router.mjs). A wait stored with nothing to end it made a loop: a step stored as only its failure started a job at every recheck,
// the job read the old failure instead of running the step, and it waited again (live, 2026-12-21, 13:19 to a hand edit).
//   { kind: 'time', at }                      ends at `at` (ms)
//   { kind: 'question', ticket, round, answer? } ends when that question is answered or decided, or, without `answer`, when it closes
//   { kind: 'ticket', ticket }                ends when that ticket is done or stopped
//   { kind: 'event', events, recheck? }       ends when one of `events` comes on the run's ticket, or at the controller's recheck
//                                             (`recheck: false`: only an event, or the pass that rewrites the step, ends it)

export const time = at => ({ kind: 'time', at });
export const question = (ticket, round, { answer = false } = {}) => ({ kind: 'question', ticket, round, ...(answer ? { answer: true } : {}) });
export const event = (events = [], { recheck = true } = {}) => ({ kind: 'event', events: [].concat(events ?? []), ...(recheck ? {} : { recheck: false }) });

const id = v => typeof v === 'string' && v.length > 0;
const KINDS = {
  time: u => (Number.isFinite(u.at) ? null : 'a time wait names no time'),
  question: u => (id(u.ticket) && Number.isInteger(u.round) && u.round > 0 ? null : 'a question wait names no ticket and round'),
  ticket: u => (id(u.ticket) ? null : 'a ticket wait names no ticket'),
  event: u => (!Array.isArray(u.events) || !u.events.every(id) ? 'an event wait names no events'
    : u.recheck === false && !u.events.length ? 'an event wait with no recheck names no events' : null),
};

// Why `until` ends nothing (a sentence), or null when it names a way out.
export function untilFault(u) {
  if (!u || typeof u !== 'object') return 'it names nothing that ends it (no time, question, ticket or event)';
  const check = KINDS[u.kind];
  return check ? check(u) : `its kind "${u.kind}" is none of time, question, ticket or event`;
}

// The hold of a failure that cannot be asked, or that failed the same way after "Try again": the step runs again after a wait that
// doubles with each hold of the same step, from the recheck up to a day. Never the fixed recheck again and again.
export const HOLD_MAX = 24 * 3600_000;
export const holdWait = (n, base) => Math.min(base * 2 ** Math.max(0, n - 1), HOLD_MAX);

// The way out of a wait that a step stored before `until` existed, read from its old fields; a time of now when it names none.
export function untilOf(out, ticket, now) {
  const o = out ?? {};
  if (o.failure && o.joins) return question(o.joins.ticket, o.joins.round);
  if (o.failure && o.asked != null) return question(ticket, o.asked, { answer: true });
  if (o.failure) return time(now);
  if (o.release) return o.release.read === undefined ? event('release-wait', { recheck: false }) : time(now);
  if (Number.isFinite(o.retryAt)) return time(o.retryAt);
  const round = o.picks ? o.asked ?? o.picks.repoAsk?.round ?? o.picks.round : o.asked;
  if (Number.isInteger(round) && round > 0) return question(ticket, round);
  if (o.wake) return event(o.wake);
  return time(now);
}

// At start: a stored wait with nothing to end it takes its way out from its old fields, or a time of now, so work stuck before this
// change goes on with no hand edit. A new engine version runs each step held on a failure once more (the release may hold its fix):
// its wait becomes a time of now, and the runner runs a failure with no question again. A failure on its own question waits for that
// answer (an answer of "Drop it" must still drop it). Returns { mended, rerun } (run ids).
export function mendWaits(db, { version } = {}) {
  const mended = [], rerun = [];
  const was = db.meta('engine-version');
  const fresh = version != null && was !== String(version);
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id);
    if (!held) continue;
    const out = held.output ?? {};
    if (untilFault(out.until)) {
      db.setStep(r.id, held.id, 'waiting', { ...out, until: untilOf(out, r.ticket, db.now()) });
      mended.push(r.id);
    }
    const own = out.asked != null && !out.joins;
    if (fresh && out.failure && !own) {
      const { asked, joins, until, ...rest } = db.waitingStep(r.id).output;
      db.setStep(r.id, held.id, 'waiting', { ...rest, rerun: String(version), until: time(db.now()) });
      rerun.push(r.id);
    }
  }
  if (fresh) db.meta('engine-version', String(version));
  return { mended, rerun };
}
