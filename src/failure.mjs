// A failed run asks the owner (owner, 2026-12-10): "Try again" reruns its step with his note, "Drop it" stops the ticket. Nothing
// else turns a failure into a cancelled ticket. Two kinds of failure: the agent ran and could not do it (its RESULT said failed),
// or the run itself broke (a crash, a timeout, an unreadable reply, short faults used up). Outages and rate limits never reach
// here: they keep waiting (src/runner.mjs, holdTransient). The same break on several tickets makes one question; the other
// runs wait on it and take its answer.
import { ask, post, choiceOf, takeLabels, wordsOf } from './questions.mjs';

export const TRY = 'Try again', DROP = 'Drop it';

// One fault, whatever ticket, run or count it names: the text with its numbers and ids taken out.
export const faultOf = error => String(error ?? '').toLowerCase().replace(/\b[a-z][a-z0-9]*-\d+\b/g, '<id>').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 300);

export function failureQuestion({ error, failed }) {
  if (failed) return {
    quoted: true,
    text: `The agent could not finish this: ${failed.reason || error}`,
    choices: [
      { label: TRY, description: 'The agent runs this step again. A note you add here goes to it.' },
      { label: DROP, description: 'Work on this ticket stops, and the ticket is marked Canceled.' },
    ],
    suggestion: failed.suggestion || TRY,
    evidence: [`Tried: ${failed.tried || 'the agent did not say'}`, `Recommends: ${failed.suggestion || 'the agent did not say'}`],
  };
  return {
    quoted: true,
    text: `This keeps breaking: ${String(error).slice(0, 500)}`,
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

// The owner's answer to a failure: null while it waits, { drop: true }, or { again: true }. A question that closed with no answer
// (the other ticket was cancelled) asks again on this ticket: { ask: true }. Only "Drop it" with no other choice drops the work;
// any other answer is a try with his words.
export function failureAnswer(db, ticket, out) {
  const where = out.joins ?? { ticket, round: out.asked };
  const q = db.entries(where.ticket, 'question').find(x => x.round === where.round);
  const a = db.entries(where.ticket, 'answer').find(x => x.round === where.round);
  if (!a) return out.joins && !waitsOnJoin(db, out) ? { ask: true } : null;
  const body = q?.body ?? {};
  const choice = choiceOf(body, a.body) ?? (() => { const { found } = takeLabels(body, [a.body?.choice, a.body?.text].filter(Boolean).join(' ')); return found.length === 1 ? found[0] : null; })();
  return { [choice === DROP ? 'drop' : 'again']: true, words: wordsOf(body, a.body), choice, where };
}
