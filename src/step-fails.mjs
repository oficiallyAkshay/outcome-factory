// The record of a failed step and the rule that answers it (owner, 2026-12-23: 43 "Try again" answers in 48 hours).
//  - One entry for each failed step before anything handles it (stepfail:<ticket>:<step>:<n>: run, class, time, error), and one for what
//    handled it (stephandled:<ticket>:<step>:<n>: retry, fix, hold, park or ask). The counts are for the ticket and the step since that
//    step last passed, so a new run, a pause or an engine restart never starts them again.
//  - A failure of no owner class runs its step again limits.unknownTries times (src/runner.mjs), then one fix ticket is filed. It never
//    asks the owner. With no fix to file the step is held for a time that doubles (src/failure.mjs holdFailure) and one alarm names it.
//  - A failure in an owner class (money, client data, brand, security, accounts, deletion, release, owner) is asked at once.

// A class the failed step stored (src/runner.mjs failStep: classOf keeps only the install's own list, else 'other'): any class but 'other' is his.
import { ticketOver } from './stage.mjs';
import { OLD_MERGE_ALARM } from './alarm-classes.mjs';
import { holdWait } from './until.mjs';
import { fromOwner } from './inputs.mjs';
export const ownerClass = cls => !!cls && cls !== 'other';
// A step the owner refused with Stop on the outbound screen is not retried.
export const OWNER_STOP = /^outbound screen refused: [\s\S]*the owner refused/;
// After this long of retries with no pass, the ticket is parked in Backlog (decided 2026-12-23: about ten runs at most).
export const PARK_AFTER = 7 * 86_400_000;

const failKey = (ticket, sid) => `stepfail:${ticket}:${sid}:`;
const handledKey = (ticket, sid) => `stephandled:${ticket}:${sid}:`;
export const stuckKey = (ticket, sid) => `engine:stuck:${ticket}:${sid}`;

// The time the step last passed in any run of the ticket, or 0.
export function lastPass(db, ticket, sid) {
  let at = 0;
  for (const r of db.runsOf(ticket)) for (const s of db.runSteps(r.id)) if (s.id === sid && s.state === 'done') at = Math.max(at, s.at ?? 0);
  return at;
}

const mine = (db, prefix, ticket) => db.keyed(prefix).filter(e => e.ticket === ticket);
export const failsSince = (db, ticket, sid) => { const p = lastPass(db, ticket, sid); return mine(db, failKey(ticket, sid), ticket).filter(e => (e.body?.at ?? 0) > p); };
export const handledSince = (db, ticket, sid, how) => { const p = lastPass(db, ticket, sid); return mine(db, handledKey(ticket, sid), ticket).filter(e => (e.body?.at ?? 0) > p && (!how || e.body.how === how)); };

// When the ticket's latest hold of this step ends (ms), or 0 when none holds it now. The hold is the ticket's and the step's, not a run's:
// a new run (placed again, handed to another machine, or withdrawn) reads the same wait the retry rule wrote, and starts no sooner.
// Only a hold that is the newest handling counts: a retry, a fix or a park after it ends it.
export function heldUntil(db, ticket, sid, base) {
  const last = handledSince(db, ticket, sid).at(-1);
  if (last?.body?.how !== 'hold') return 0;
  if (holdEnded(db, ticket, sid, last.body.at ?? 0)) return 0;
  return (last.body.at ?? 0) + holdWait(last.body.n ?? 1, base);
}

// Whether the cause of a hold written at `since` is gone. Any one of these after the hold ends it:
//  - the owner answered a question of the ticket;
//  - a blocker of the ticket that was filed after the hold is done;
//  - the step started again and the engine itself stopped it (an engine or browser restart, a move to another machine), no fault of its own.
// A step that fails again by its own fault gets the next hold in the row: the count never starts again.
export function holdEnded(db, ticket, sid, since) {
  if (db.saidEntries(ticket).some(e => fromOwner(e) && (e.at ?? 0) > since)) return true;
  const t = db.ticket(ticket);
  for (const b of t?.blockers ?? []) {
    const x = db.ticket(b);
    if (x && (x.created ?? 0) > since && (x.stage === 'done' || (t.closedBlockers ?? []).includes(b))) return true;
  }
  const short = String(sid).split('/').pop();
  for (const r of db.runsOf(ticket)) {
    for (const k of db.triesOf(r.id)) {
      if (k.start > since && (k.step === sid || k.step === short) && (k.ended === 'restart' || k.ended === 'cancelled')) return true;
    }
  }
  return false;
}

// How many times the step failed with this same error since it last passed (the current failure counts: it is stored first).
export const sameFails = (db, ticket, sid, error) => { const e = String(error ?? '').slice(0, 500); return failsSince(db, ticket, sid).filter(x => x.body?.error === e).length; };
export const SAME_SHAPE_FAILS = 3;

// Store the failed step, before anything handles it.
export function recordFail(db, { ticket, run, sid, class: cls, error }) {
  const n = mine(db, failKey(ticket, sid), ticket).length + 1;
  db.addEntry({ ticket, kind: 'stepfail', key: `${failKey(ticket, sid)}${n}`, body: { text: `The step ${sid} failed (try ${n}).`, run, step: sid, class: cls ?? 'other', at: db.now(), error: String(error ?? '').slice(0, 500) } });
  return n;
}
// Store what handled the failure: retry, fix (with the fix ticket's id), hold, park or ask.
export function recordHandled(db, { ticket, sid }, how, extra = {}) {
  const n = mine(db, handledKey(ticket, sid), ticket).length + 1;
  db.addEntry({ ticket, kind: 'stephandled', key: `${handledKey(ticket, sid)}${n}`, body: { text: `The failure of ${sid} was handled: ${how}.`, how, step: sid, at: db.now(), ...extra } });
  return n;
}

// The agent's own verdict on a failed step: the work cannot be done as written, is not reachable, or needs more sessions. A retry or a new
// ticket cannot change it, so it is held on the ticket with its reason (src/runner.mjs unknownFault).
const VERDICT = /(?:still )?cannot finish|no code or tests? can fix|cannot be (?:done|built|made|reached) as written|can ?not be done as written|not reachable|unreachable|needs? more (?:than one )?sessions?|more than one session|too (?:big|large) for one session/i;
export const isVerdict = failed => !!failed && (failed.verdict === true || VERDICT.test(`${failed.reason ?? ''} ${failed.suggestion ?? ''}`));

// The instruction an automatic retry gives the step: the try, the last reason, what was tried, what the agent suggested.
export function retryText({ n, max, error, failed }) {
  const head = `This is try ${n + 1} of ${max + 1} of this step.`;
  if (failed) return [head, `Your last try ended as failed. Reason: ${failed.reason || String(error ?? '').slice(0, 1000) || 'none given'}.`, `What you tried: ${failed.tried || 'you did not say'}.`, `What you suggested: ${failed.suggestion || 'nothing'}.`, 'Do not repeat what was tried. Take another way, or end failed again with a new reason.'].join('\n');
  const why = String(error ?? '').slice(0, 1500);
  return [head, why ? `Your last try of this step ended with this error: ${why}` : 'Your last try of this step ended with no reason.', 'Do not repeat what was tried.'].join('\n');
}

// The failure that has run longest with no pass: when the retries went on for seven days, the ticket is parked in Backlog (intent held)
// with a note that names the step and the cause. The alarm stays. A person moves it out of Backlog to start the retries again.
export function parkIfStale(db, { ticket, sid, cause }, adapters = {}) {
  const since = Math.max(failsSince(db, ticket, sid)[0]?.body?.at ?? db.now(), ...handledSince(db, ticket, sid, 'park').map(e => e.body.at));
  if (db.now() - since < PARK_AFTER || db.ticket(ticket)?.intent === 'held') return false;
  db.tx(() => {
    db.setIntent(ticket, 'held', adapters.tracker?.name);
    recordHandled(db, { ticket, sid }, 'park');
    db.addEntry({ ticket, kind: 'note', key: `stepfail-park:${ticket}:${sid}:${db.now()}`, body: { text: `Moved to Backlog: the step ${sid} has failed for 7 days with no pass. Cause: ${String(cause ?? 'none given').slice(0, 500)}. Nothing runs for it until you move it out of Backlog.` } });
  });
  return true;
}

// The alarm of a held step stays across runs until the step passes or the ticket ends.
// A step no longer fails when it runs again or waits with no failure kept (a question, a quiet wait), whatever its state of passing.
const failingNow = (db, ticket, sid, since) => {
  const mine = db.runsOf(ticket).flatMap(r => db.runSteps(r.id)).filter(s => s.id === sid && (s.at ?? 0) >= since);
  return !mine.some(s => s.state === 'running' || (s.state === 'waiting' && !s.output?.failure));
};
// One rule for when a ticket has ended: closed or cancelled, or Done or stopped, or gone. Both the stuck-step and the merge-wait alarms read it.
export function clearStuckAlarms(db) {
  for (const a of db.alarms().filter(x => x.key.startsWith('engine:stuck:'))) {
    const t = db.ticket(a.ticket), sid = a.key.slice(`engine:stuck:${a.ticket}:`.length);
    const passed = !!t && lastPass(db, a.ticket, sid) > (a.first ?? 0);
    const over = ticketOver(t);
    // Only a pass of the step, or the ticket ending as Done, is a recovery. A step that only runs again, or a ticket that is stopped,
    // closed or cancelled with its step still failing, has not recovered: counting it filed a fix ticket for the alarm again and again.
    if (passed || t?.stage === 'done') db.clearAlarm(a.key);
    else if (over) db.clearAlarm(a.key, { counted: false });
    else if (!failingNow(db, a.ticket, sid, a.first ?? 0)) db.clearAlarm(a.key, { counted: false });
  }
}

// A step held for a look-again that named no thing, or a time already past, failed on a shape the engine now accepts (a look-again now
// ends the step done, src/runner.mjs). Its hold ran up to a day and kept the alarm. The hold ends now, so the step runs again under the current code.
const OLD_LOOK_SHAPE = /waits to look again and names no typed thing it watches: (?:it names no thing|the time to wait for has already passed)/;
export function releaseOldLookHolds(db) {
  let n = 0;
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id), u = held?.output?.until;
    if (!held || u?.kind !== 'time' || u.at <= db.now() || !OLD_LOOK_SHAPE.test(String(held.output?.failure?.error ?? ''))) continue;
    db.setStep(r.id, held.id, 'waiting', { ...held.output, until: { ...u, at: db.now() } });
    n++;
  }
  return n;
}

// The alarms of the merges an older engine made: nothing raises or clears them now, so the first tick takes them away.
export function clearOldMergeAlarms(db) {
  // The rows go with their history: a clear would count as a recovery, and three of them file the fix ticket of a cause nothing raises.
  for (const a of db.alarmRows()) if (OLD_MERGE_ALARM.test(a.key)) db.dropAlarms(a.key);
}

// A landing held for a pull request that was open, green and not merged (a branch with a merge commit in a repository that merges only by
// rebase, before the engine made its own one commit) ran up to a day before it looked again, past the fix. Each ticket is freed once, so
// the step runs under the current code; a step that fails the same way afterwards keeps its hold.
const OLD_LANDING_HOLD = /is open and not merged/;
const FREED_LANDING = 'landing-hold-freed:';
export function releaseOldLandingHolds(db) {
  let n = 0;
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id), u = held?.output?.until;
    if (!held || u?.kind !== 'time' || u.at <= db.now() || !OLD_LANDING_HOLD.test(String(held.output?.failure?.error ?? ''))) continue;
    if (db.kv(`${FREED_LANDING}${r.ticket}`)) continue;
    db.kv(`${FREED_LANDING}${r.ticket}`, String(db.now()));
    db.setStep(r.id, held.id, 'waiting', { ...held.output, until: { ...u, at: db.now() } });
    n++;
  }
  return n;
}
