// A failed run asks the owner (owner, 2026-12-10): "Try again" reruns its step with his note, "Drop it" stops the ticket. Nothing
// else turns a failure into a cancelled ticket. Two kinds of failure: the agent ran and could not do it (its RESULT said failed),
// or the run itself broke (a crash, a timeout, an unreadable reply, short faults used up). Outages and rate limits never reach
// here: they keep waiting (src/runner.mjs, holdTransient). The same break on several tickets makes one question; the other
// runs wait on it and take its answer.
import { ask, titleBody, post, choiceOf, wordsOf } from './questions.mjs';
import { faultOf } from './stage.mjs';
import { isShapeFault } from '../adapters/agent/result.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { time, question, holdWait } from './until.mjs';
import { ownerClass, OWNER_STOP, handledSince, recordHandled, stuckKey, parkIfStale } from './step-fails.mjs';

export const TRY = 'Try again', DROP = 'Drop it';

// What each choice does, said in the body above the choices.
const CHOICES_SAY = ['Try again: the step runs again from the start with your note.', 'Drop it: the ticket closes as Canceled, and its work stops.'];
// A step that keeps breaking: a whole plain title and a body in plain words. The tool's own error text is evidence, never the title
// (a title once read "This keeps breaking: gh exited 1: GraphQL: ...").
export const brokeTitle = ticket => `A step of ${ticket || 'this ticket'} keeps failing: what next?`;
export const brokeBody = cause => ['The same step failed several times in a row, so the engine stopped and asks you.',
  cause ? `Cause: ${cause}` : 'The engine found no cause. The error it gave is in the evidence.', ...CHOICES_SAY].join('\n');

export function failureQuestion({ error, failed, cause, ticket, class: cls }) {
  const own = ownerClass(cls) ? { class: cls } : {}; // the class the failed step stored
  if (failed) return {
    quoted: true, ...own,
    ...titleBody(`The agent could not finish this: ${failed.reason || error}`, 'The agent could not finish this step. Try again, or drop it?', ['The agent tried this step and could not finish it.', ...CHOICES_SAY].join('\n')),
    choices: [
      { label: TRY, description: 'The ticket runs this step again with your note. Its work continues.' },
      { label: DROP, description: 'The ticket closes as Canceled. Its work stops, and you must reopen it to continue.' },
    ],
    suggestion: failed.suggestion || TRY,
    evidence: [`Tried: ${failed.tried || 'the agent did not say'}`, `Recommends: ${failed.suggestion || 'the agent did not say'}`],
  };
  return {
    quoted: true, ...own,
    text: brokeTitle(ticket),
    body: brokeBody(cause),
    choices: [
      { label: TRY, description: 'The ticket runs this step again from the start with your note. Its work continues.' },
      { label: DROP, description: 'The ticket closes as Canceled. Its work stops, and you must reopen it to continue.' },
    ],
    suggestion: `${TRY} once the cause is fixed`,
    evidence: [...(cause ? [`Cause: ${cause}`] : []), String(error).slice(0, 2000)],
  };
}

// The open question of another ticket that asks about the same break, as { ticket, round }; null when there is none. The same break
// is the same error word for word in the same repository: a text with its numbers taken out ("merge conflict on pull request #")
// joined a desk pull request to an engine one). Only each run's own id is taken out, so a start fault naming its run ("job <run> died")
// still joins: the run id names the asker, not the break.
const ownText = (error, run) => run ? String(error).split(run).join('<run>') : String(error);
function sameBreak(db, ticket, run, error) {
  const mine = ownText(error, run);
  const repo = db.ticket(ticket)?.repo ?? null;
  for (const t of db.openQuestionIds()) {
    if (t === ticket || (db.ticket(t)?.repo ?? null) !== repo) continue;
    const round = db.openQuestion(t)?.round;
    for (const r of db.runsOf(t)) {
      const out = db.runSteps(r.id).find(s => s.state === 'waiting')?.output;
      if (out?.failure && ownText(out.failure.error, r.id) === mine && out.asked === round) return { ticket: t, round };
    }
  }
  return null;
}

// The open question of another ticket whose blocked agent named the same browser cause (src/signed-in-browser.mjs, browserCause), as
// { ticket, round }; null when there is none. The signed-in browser is the machine's, so tickets of any repository join.
export function sameBrowser(db, ticket, cause) {
  if (!cause) return null;
  for (const t of db.openQuestionIds()) {
    if (t === ticket) continue;
    const round = db.openQuestion(t)?.round;
    for (const r of db.runsOf(t)) {
      const out = db.runSteps(r.id).find(s => s.state === 'waiting')?.output;
      if (out?.browser === cause && out.asked === round) return { ticket: t, round };
    }
  }
  return null;
}

// Ask about the failure of step `sid`: the step waits on the question, or on the open question of the same break on another
// ticket. Returns the waiting result. The check for that question and the new question are one transaction, so three runs
// that break at once make one question.
export async function askFailure(db, { ticket, run, sid, error, kind, class: cls, failed, shape, cause }, adapters = {}, rules = {}) {
  if (isFinal(db, run, sid)) return dropAsk(db, run, sid);
  // Only a failure in one of the owner's classes, or a Stop of his on the outbound screen, is asked. Any other is held and asks nothing.
  if (!ownerClass(cls) && !OWNER_STOP.test(String(error ?? ''))) return holdFailure(db, { ticket, run, sid, error, kind, class: cls, failed, cause }, cause || `no fix ticket could be filed: ${String(error ?? "").slice(0, 200)}`, db, adapters);
  const failure = { error: String(error ?? ''), kind: kind ?? null, class: cls ?? null, ...(failed ? { failed } : { fault: faultOf(error) }), ...(shape ? { shape: true } : {}), ...(cause ? { cause } : {}) };
  const made = db.tx(() => {
    // An answer of the wrong shape (a RESULT line, a question, a review) is this agent's own slip, already sent back to it: it never
    // waits on another ticket's question.
    const joins = failed || shape || isShapeFault(failure.error) ? null : sameBreak(db, ticket, run, failure.error);
    if (joins) { db.setStep(run, sid, 'waiting', { failure, joins, until: question(joins.ticket, joins.round) }); return { joins }; }
    const round = ask(db, ticket, { classes: rules.classes, ...failureQuestion({ ...failure, ticket }) });
    // He answered this failure on this state: no second question; the step is held for a growing time and then runs again.
    if (db.entries(ticket, 'answer').some(a => a.round === round)) return { repeat: round };
    db.setStep(run, sid, 'waiting', { failure, asked: round, until: question(ticket, round, { answer: true }) });
    return { round };
  });
  if (made.repeat) return holdFailure(db, { ticket, run, sid, error, kind, class: cls, failed, cause }, `it failed the same way after your answer to question ${made.repeat}`);
  try { db.clearAlarm(`engine:ask:${run}`); } catch {} // the question is stored: an alarm that it could not be goes
  if (made.joins) {
    db.addEntry({ ticket, kind: 'note', key: `joins:${run}:${sid}:${made.joins.ticket}:${made.joins.round}`, body: { text: `The same fault stopped ${made.joins.ticket}. This ticket waits on question ${made.joins.round} there and takes its answer.` } });
    return { state: 'waiting', step: sid, joins: made.joins };
  }
  await post(db, ticket, made.round, adapters, { base: rules.base, classes: rules.classes });
  return { state: 'waiting', step: sid, asked: made.round };
}

// The joined question that is still open: the run waits on it.
export const waitsOnJoin = (db, out) => !!out?.joins && db.openQuestion(out.joins.ticket)?.round === out.joins.round;

// Words name a choice only when they are that whole label, case and end punctuation aside: "Please do not drop it" is a try.
const wholeLabel = (question, words) => choiceOf(question, { text: String(words ?? '').trim().replace(/[\s.!?,;:]+$/u, '') });

// The owner's answer to a failure: null while it waits, { drop: true }, or { again: true }. A question that closed with no answer
// (the other ticket was cancelled) asks again on this ticket: { ask: true }. Only an answer that is the whole "Drop it" label drops the work;
// any other answer is a try with his words.
export function failureAnswer(db, ticket, out) {
  const where = out.joins ?? { ticket, round: out.asked };
  const q = db.entries(where.ticket, 'question').find(x => x.round === where.round);
  const a = db.entries(where.ticket, 'answer').find(x => x.round === where.round);
  if (!a) return out.joins && !waitsOnJoin(db, out) ? { ask: true } : null;
  const body = q?.body ?? {};
  const choice = choiceOf(body, a.body) ?? wholeLabel(body, a.body?.choice) ?? wholeLabel(body, a.body?.text);
  return { [choice === DROP ? 'drop' : 'again']: true, words: wordsOf(body, a.body), choice, where };
}

// A done step is final (src/db.mjs): a failure that names it is never asked, the ask alarm of its run goes, and the run resumes
// from its first step not done. Asking wrote to the done step, the database refused it, and the alarm came again on every pass.
const isFinal = (db, run, sid) => db.step(run, sid)?.state === 'done';
function dropAsk(db, run, sid) {
  try { db.clearAlarm(`engine:ask:${run}`); } catch {}
  return { state: 'waiting', step: sid };
}

// A failure that cannot be asked, for any reason (its question could not be stored, or it failed the same way after "Try again"), never
// ends the run as failed (only "Drop it" cancels, owner, 2026-12-10): the step waits for a time that doubles with each hold of the same
// step (src/until.mjs holdWait), then runs again (src/runner.mjs). One engine alarm names the fault. A step that already waits on a
// question keeps that wait. Before, the hold named nothing that ends it, and the next pass asked, found the answer and held again.
export function holdFailure(db, { ticket, run, sid, error, kind, class: cls, failed, cause }, why, alarms = db, adapters = {}) {
  if (isFinal(db, run, sid)) return dropAsk(alarms, run, sid);
  const held = db.step(run, sid)?.output;
  if (held?.failure && (held.asked != null || held.joins) && held.until) return { state: 'waiting', step: sid };
  const n = handledSince(db, ticket, sid, 'hold').length + 1; // the count is the ticket's and the step's, so a new run goes on from it
  const wait = holdWait(n, DEFAULT_POLICY.recheck), at = db.now() + wait;
  const reason = String(why?.message ?? why ?? ''), what = (cause && !reason.includes(cause) ? `${reason}${reason ? ': ' : ''}${cause}` : reason || String(error ?? '')).slice(0, 300);
  try { recordHandled(db, { ticket, sid }, 'hold', { run, n }); } catch {}
  // One alarm for the ticket and the step names the cause. It stays across runs until the step passes or the ticket ends. It files nothing.
  try { alarms.alarm({ key: stuckKey(ticket, sid), ticket, text: `${ticket}: the step ${sid} keeps failing and is not asked about. It runs again in ${Math.round(wait / 60_000)} min (hold ${n}). Cause: ${what}` }); } catch {}
  try { parkIfStale(db, { ticket, sid, cause: what }, adapters); } catch {}
  db.setStep(run, sid, 'waiting', { failure: { error: String(error ?? ''), kind: kind ?? null, class: cls ?? null, ...(failed ? { failed } : {}), ...(cause ? { cause } : {}) }, holds: n, until: time(at) });
  return { state: 'waiting', step: sid, retryAt: at };
}

// A failure found outside a step's own work (a job that keeps dying at start, a run with no runbook) asks like a failed step.
// The owner's word on the step it holds: 'drop' ("Drop it": the step is failed and dropped, the caller ends the run), 'wait'
// (his question is still open) or 'ask' (no question yet, or "Try again" and it broke again).
export function heldFailure(db, { ticket, run, sid }) {
  const out = db.step(run, sid)?.output;
  if (!out?.failure || (out.asked == null && !out.joins)) return 'ask';
  const said = failureAnswer(db, ticket, out);
  if (!said) return 'wait';
  if (!said.drop) return 'ask';
  db.setStep(run, sid, 'failed', { ...out.failure, dropped: true });
  db.addEntry({ ticket, kind: 'finding', body: { kind: 'fatal', class: 'other', state: 'failed', step: sid, error: out.failure.error, dropped: true } });
  return 'drop';
}
