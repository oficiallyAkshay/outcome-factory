// What ends a wait. A waiting step names it in one typed field of its output, `until`, and the one writer of steps (src/db.mjs setStep)
// refuses a waiting step without it. The controller's due check and the card's words read only this field (src/controller.mjs,
// src/router.mjs). A wait stored with nothing to end it made a loop: a step stored as only its failure started a job at every recheck,
// the job read the old failure instead of running the step, and it waited again (live, 2026-12-21, 13:19 to a hand edit).
//   { kind: 'time', at }                      ends at `at` (ms)
//   { kind: 'question', ticket, round, answer? } ends when that question is answered or decided, or, without `answer`, when it closes
//   { kind: 'ticket', ticket }                ends when that ticket is done or stopped
//   { kind: 'event', events, recheck? }       ends when one of `events` comes on the run's ticket, or at the controller's recheck
//                                             (`recheck: false`: only an event, or the pass that rewrites the step, ends it)
//                                             (`at`: also at that time, sooner than the recheck: a merge the host makes in seconds)
//                                             (`since`: an event from this time on counts, not only one after the step was stored: a check
//                                             that ended while the step read GitHub is not missed)

export const time = at => ({ kind: 'time', at });
export const question = (ticket, round, { answer = false } = {}) => ({ kind: 'question', ticket, round, ...(answer ? { answer: true } : {}) });
export const event = (events = [], { recheck = true, at = null, since = null } = {}) => ({ kind: 'event', events: [].concat(events ?? []), ...(recheck ? {} : { recheck: false }), ...(Number.isFinite(at) ? { at } : {}), ...(Number.isFinite(since) ? { since } : {}) });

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

// The one capped doubling of every wait that grows: `base` at the first try, twice that at each next one, never over `max`.
// This file stays a leaf (src/db.mjs loads it), so the policy defaults are filled by src/runner.mjs.
export const backoff = (n, base, max) => Math.min(base * 2 ** Math.max(0, n - 1), max);

// The hold of a failure that cannot be asked, or that failed the same way after "Try again": the step runs again after a wait that
// doubles with each hold of the same step, from the recheck up to a day. Never the fixed recheck again and again.
export const HOLD_MAX = 24 * 3600_000;
export const holdWait = (n, base) => backoff(n, base, HOLD_MAX);

// Whether a held failure may run again on a new engine version: at most once per length of its current hold, counted from the last
// version rerun across the chain of holds (each rerun that fails stores the next, longer hold, with no mark). A fix for the failure
// that was done since the hold began lets it run at once. The holds and the fix tickets are the ones the retry rule already stores.
function versionDue(db, ticket, sid, recheck) {
  const last = Number(db.kv(`version-rerun:${ticket}:${sid}`)) || 0;
  if (!last) return true;
  const hold = db.keyed(`stephandled:${ticket}:${sid}:`).filter(e => e.ticket === ticket && e.body?.how === 'hold').at(-1)?.body;
  if (!hold) return true;
  if (db.tickets().some(t => t.title?.startsWith(`Unblock ${ticket}:`) && t.stage === 'done' && (t.updated ?? 0) > Math.max(last, hold.at ?? 0))) return true;
  return db.now() - last >= holdWait(hold.n ?? 1, recheck);
}

// At start, a new engine version runs each step held on a failure once more (the release may hold its fix): its wait becomes a time
// of now, and the runner runs a failure with no question again, at most once per hold. A failure on its own question waits for that answer (an answer of
// "Drop it" must still drop it). Returns { rerun } (run ids).
export function mendWaits(db, { version, holdGone, recheck = 10 * 60_000 } = {}) {
  const rerun = [];
  const was = db.meta('engine-version');
  const fresh = version != null && was !== String(version);
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id);
    if (!held) continue;
    const out = held.output ?? {};
    const own = out.asked != null && !out.joins;
    // Once per hold: the rerun is marked on the step, so a later new version inside the same hold keeps its stored until. A rerun that
    // fails again stores the next hold with no mark, so that hold may run once more on the next version.
    if (fresh && out.failure && !own && out.rerun == null && versionDue(db, r.ticket, held.id, recheck)) {
      const { asked, joins, until, ...rest } = out;
      db.kv(`version-rerun:${r.ticket}:${held.id}`, String(db.now()));
      db.setStep(r.id, held.id, 'waiting', { ...rest, rerun: String(version), until: time(db.now()) });
      rerun.push(r.id);
    } else if (fresh && out.held === 'hold' && out.until?.kind === 'time' && out.until.at > db.now() && holdGone?.(r.ticket, held.id)) {
      // A hold of a step with no earlier output stores no failure: it ends when its cause was answered or fixed (src/step-fails.mjs holdEnded).
      db.setStep(r.id, held.id, 'waiting', { ...out, rerun: String(version), until: time(db.now()) });
      rerun.push(r.id);
    }
  }
  if (fresh) db.meta('engine-version', String(version));
  return { rerun };
}

// At start, a run that waits in a timed wait the ticket set for itself (a look-again wait, or the hold of a build's live check) ends
// it: a ticket closes when its work merges, and its line's proof reads the result after the close. The step stays waiting with
// `ended` and a time of now, so the next pass resumes it and the runner sets it done without running the agent again. Each run on its
// own: one bad row never stops the others. Returns { ended } (run ids).
export function endOldHolds(db) {
  const ended = [];
  for (const r of db.runsIn('waiting')) {
    try {
      const held = db.waitingStep(r.id), out = held?.output ?? {};
      if (!held || !(out.look || out.live) || out.ended === true) continue;
      db.setStep(r.id, held.id, 'waiting', { ...out, ended: true, until: time(db.now()) });
      ended.push(r.id);
    } catch {}
  }
  return { ended };
}
