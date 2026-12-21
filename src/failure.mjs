// A failed run asks the owner (owner, 2026-12-10): "Try again" reruns its step with his note, "Drop it" stops the ticket. Nothing
// else turns a failure into a cancelled ticket. Two kinds of failure: the agent ran and could not do it (its RESULT said failed),
// or the run itself broke (a crash, a timeout, an unreadable reply, short faults used up). Outages and rate limits never reach
// here: they keep waiting (src/runner.mjs, holdTransient). The same break on several tickets makes one question; the other
// runs wait on it and take its answer.
import { ask, titleBody, post, choiceOf, wordsOf } from './questions.mjs';
import { faultOf } from './stage.mjs';
import { isShapeFault } from '../adapters/agent/result.mjs';

export const TRY = 'Try again', DROP = 'Drop it';

export function failureQuestion({ error, failed, cause }) {
  if (failed) return {
    quoted: true,
    ...titleBody(`The agent could not finish this: ${failed.reason || error}`, 'The agent could not finish this step. Try again, or drop it?'),
    choices: [
      { label: TRY, description: 'The ticket runs this step again with your note. Its work continues.' },
      { label: DROP, description: 'The ticket closes as Canceled. Its work stops, and you must reopen it to continue.' },
    ],
    suggestion: failed.suggestion || TRY,
    evidence: [`Tried: ${failed.tried || 'the agent did not say'}`, `Recommends: ${failed.suggestion || 'the agent did not say'}`],
  };
  return {
    quoted: true,
    ...titleBody(`This keeps breaking: ${String(error).slice(0, 500)}`, 'This step keeps breaking. Try again, or drop it?', cause ? `Cause: ${cause}` : ''),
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

// Ask about the failure of step `sid`: the step waits on the question, or on the open question of the same break on another
// ticket. Returns the waiting result. The check for that question and the new question are one transaction, so three runs
// that break at once make one question.
export async function askFailure(db, { ticket, run, sid, error, kind, class: cls, failed, shape, cause }, adapters = {}, rules = {}) {
  if (isFinal(db, run, sid)) return dropAsk(db, run, sid);
  const failure = { error: String(error ?? ''), kind: kind ?? null, class: cls ?? null, ...(failed ? { failed } : { fault: faultOf(error) }), ...(shape ? { shape: true } : {}), ...(cause ? { cause } : {}) };
  const made = db.tx(() => {
    // An answer of the wrong shape (a RESULT line, a question, a review) is this agent's own slip, already sent back to it: it never
    // waits on another ticket's question.
    const joins = failed || shape || isShapeFault(failure.error) ? null : sameBreak(db, ticket, run, failure.error);
    if (joins) { db.setStep(run, sid, 'waiting', { failure, joins }); return { joins }; }
    const round = ask(db, ticket, { classes: rules.classes, ...failureQuestion(failure) });
    // He answered this failure on this state: the step holds with no question until an agent round or another change (the store).
    if (db.entries(ticket, 'answer').some(a => a.round === round)) return { repeat: round };
    db.setStep(run, sid, 'waiting', { failure, asked: round });
    return { round };
  });
  if (made.repeat) return holdFailure(db, { ticket, run, sid, error, kind, class: cls, failed, cause }, `it failed the same way after your answer to question ${made.repeat}, and nothing changed since. Edit the ticket to ask again, or cancel it`);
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

// A failure whose question could not be stored never ends the run as failed (only "Drop it" cancels, owner, 2026-12-10): the step
// waits with its failure and no question, the next pass asks again, and one engine alarm names the fault.
export function holdFailure(db, { ticket, run, sid, error, kind, class: cls, failed, cause }, why, alarms = db) {
  if (isFinal(db, run, sid)) return dropAsk(alarms, run, sid);
  try { alarms.alarm({ key: `engine:ask:${run}`, ticket, text: `the failure of ${ticket} could not be asked, the run waits and asks again: ${String(why?.message ?? why).slice(0, 300)}` }); } catch {}
  const held = db.step(run, sid)?.output;
  if (!(held?.failure && (held.asked != null || held.joins))) db.setStep(run, sid, 'waiting', { failure: { error: String(error ?? ''), kind: kind ?? null, class: cls ?? null, ...(failed ? { failed } : {}), ...(cause ? { cause } : {}) } });
  return { state: 'waiting', step: sid };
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
