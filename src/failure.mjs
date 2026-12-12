// A failed run asks the owner (owner, 2026-12-10): "Try again" reruns its step with his note, "Drop it" stops the ticket. Nothing
// else turns a failure into a cancelled ticket. Two kinds of failure: the agent ran and could not do it (its RESULT said failed),
// or the run itself broke (a crash, a timeout, an unreadable reply, short faults used up). Outages and rate limits never reach
// here: they keep waiting (src/runner.mjs, holdTransient). The same break on several tickets makes one question; the other
// runs wait on it and take its answer.
import { ask, titleBody, post, choiceOf, takeLabels, wordsOf } from './questions.mjs';

export const TRY = 'Try again', DROP = 'Drop it';

// One fault, whatever ticket, run or count it names: the text with its numbers and ids taken out.
export const faultOf = error => String(error ?? '').toLowerCase().replace(/\b[a-z][a-z0-9]*-\d+\b/g, '<id>').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 300);

export function failureQuestion({ error, failed }) {
  if (failed) return {
    quoted: true,
    ...titleBody(`The agent could not finish this: ${failed.reason || error}`, 'The agent could not finish this step. Try again, or drop it?'),
    choices: [
      { label: TRY, description: 'The agent runs this step again. A note you add here goes to it.' },
      { label: DROP, description: 'Work on this ticket stops, and the ticket is marked Canceled.' },
    ],
    suggestion: failed.suggestion || TRY,
    evidence: [`Tried: ${failed.tried || 'the agent did not say'}`, `Recommends: ${failed.suggestion || 'the agent did not say'}`],
  };
  return {
    quoted: true,
    ...titleBody(`This keeps breaking: ${String(error).slice(0, 500)}`, 'This step keeps breaking. Try again, or drop it?'),
    choices: [
      { label: TRY, description: 'The step runs again from the start, with its retries counted again. A note you add here goes to the agent.' },
      { label: DROP, description: 'Work on this ticket stops, and the ticket is marked Canceled.' },
    ],
    suggestion: `${TRY} once the cause is fixed`,
    evidence: [String(error).slice(0, 2000)],
  };
}

// The open question of another ticket that asks about the same break, as { ticket, round }; null when there is none.
function sameBreak(db, ticket, fault) {
  for (const t of db.openQuestionIds()) {
    if (t === ticket) continue;
    const round = db.openQuestion(t)?.round;
    for (const r of db.runsOf(t)) {
      const out = db.runSteps(r.id).find(s => s.state === 'waiting')?.output;
      if (out?.failure?.fault === fault && out.asked === round) return { ticket: t, round };
    }
  }
  return null;
}

// Ask about the failure of step `sid`: the step waits on the question, or on the open question of the same break on another
// ticket. Returns the waiting result. The check for that question and the new question are one transaction, so three runs
// that break at once make one question.
export async function askFailure(db, { ticket, run, sid, error, kind, class: cls, failed }, adapters = {}, rules = {}) {
  const failure = { error: String(error ?? ''), kind: kind ?? null, class: cls ?? null, ...(failed ? { failed } : { fault: faultOf(error) }) };
  const made = db.tx(() => {
    const joins = failed ? null : sameBreak(db, ticket, failure.fault);
    if (joins) { db.setStep(run, sid, 'waiting', { failure, joins }); return { joins }; }
    const before = db.openQuestion(ticket);
    const round = ask(db, ticket, { classes: rules.classes, ...failureQuestion(failure) });
    db.setStep(run, sid, 'waiting', { failure, asked: round });
    return { round, fresh: !before };
  });
  try { db.clearAlarm(`engine:ask:${run}`); } catch {} // the question is stored: an alarm that it could not be goes
  if (made.joins) {
    db.addEntry({ ticket, kind: 'note', key: `joins:${run}:${sid}:${made.joins.ticket}:${made.joins.round}`, body: { text: `The same fault stopped ${made.joins.ticket}. This ticket waits on question ${made.joins.round} there and takes its answer.` } });
    return { state: 'waiting', step: sid, joins: made.joins };
  }
  if (made.fresh) await post(db, ticket, made.round, adapters, { base: rules.base });
  return { state: 'waiting', step: sid, asked: made.round };
}

// The joined question that is still open: the run waits on it.
export const waitsOnJoin = (db, out) => !!out?.joins && db.openQuestion(out.joins.ticket)?.round === out.joins.round;

// Typed words name a choice only when they are that whole label, case and end punctuation aside: "Please do not drop it" is a try.
const typedLabel = (question, text) => choiceOf(question, { text: String(text ?? '').trim().replace(/[\s.!?,;:]+$/u, '') });

// The owner's answer to a failure: null while it waits, { drop: true }, or { again: true }. A question that closed with no answer
// (the other ticket was cancelled) asks again on this ticket: { ask: true }. Only "Drop it" with no other choice drops the work;
// any other answer is a try with his words.
export function failureAnswer(db, ticket, out) {
  const where = out.joins ?? { ticket, round: out.asked };
  const q = db.entries(where.ticket, 'question').find(x => x.round === where.round);
  const a = db.entries(where.ticket, 'answer').find(x => x.round === where.round);
  if (!a) return out.joins && !waitsOnJoin(db, out) ? { ask: true } : null;
  const body = q?.body ?? {};
  const choice = choiceOf(body, a.body) ?? typedLabel(body, a.body?.text) ?? (() => { const { found } = takeLabels(body, a.body?.choice ?? ''); return found.length === 1 ? found[0] : null; })();
  return { [choice === DROP ? 'drop' : 'again']: true, words: wordsOf(body, a.body), choice, where };
}

// A failure whose question could not be stored never ends the run as failed (only "Drop it" cancels, owner, 2026-12-10): the step
// waits with its failure and no question, the next pass asks again, and one engine alarm names the fault.
export function holdFailure(db, { ticket, run, sid, error, kind, class: cls, failed }, why, alarms = db) {
  try { alarms.alarm({ key: `engine:ask:${run}`, ticket, text: `the failure of ${ticket} could not be asked, the run waits and asks again: ${String(why?.message ?? why).slice(0, 300)}` }); } catch {}
  const held = db.step(run, sid)?.output;
  if (!(held?.failure && (held.asked != null || held.joins))) db.setStep(run, sid, 'waiting', { failure: { error: String(error ?? ''), kind: kind ?? null, class: cls ?? null, ...(failed ? { failed } : {}) } });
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
