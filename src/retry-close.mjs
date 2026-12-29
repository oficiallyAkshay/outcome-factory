// At engine start: an open question on a failed step of no owner class is closed, and its step runs again as one try under the retry rule
// (src/step-fails.mjs). Before the rule, every failure asked the owner; a question left open would hold its run for ever.
//  - The class is read from the step (output.failure.class), never from the question: every failure question was stored as class "other".
//  - A question in an owner class, and a Stop on the outbound screen, stay open. A ticket in Canceled is not touched.
//  - Safe to repeat: the closing note has a kv mark (`retry-closed:`). A step is made to run again only while its question has that note, so a closed
//    question is not closed twice, and a stop halfway is finished at the next start.
import { ownerClass, OWNER_STOP, handledSince, recordHandled, recordFail, retryText } from './step-fails.mjs';
import { time } from './until.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { CLOSED_TICKET } from './stage.mjs';
import { machineStepAsk, engineActs } from './choice-rules.mjs';
import { classOf } from './questions.mjs';

export const RULE_SINCE = 'retry-rule-since', POST = 'retry-post:', CLOSED = 'retry-closed:';
const WHY = 'the engine retries this by rule now';

const asksRetry = f => !!f && !ownerClass(f.class) && !OWNER_STOP.test(String(f.error ?? ''));
const target = o => (o?.joins ? { ticket: o.joins.ticket, round: o.joins.round } : null);
const live = (db, id) => !CLOSED_TICKET.includes(db.ticket(id)?.intent);
const closedByRule = (db, t, round) => db.kv(`${CLOSED}${t}:${round}`) !== null;

export function closeFailureAsks(db, policy = DEFAULT_POLICY) {
  if (db.kv(RULE_SINCE) === null) db.kv(RULE_SINCE, String(db.now())); // when the retry rule first started: the counts read from here
  const max = policy.unknownTries ?? DEFAULT_POLICY.unknownTries;
  const waiting = db.runsIn('waiting').map(r => ({ r, w: db.waitingStep(r.id) })).filter(x => x.w?.output?.failure && live(db, x.r.ticket));
  let closed = 0;
  for (const t of db.openQuestionIds()) {
    const q = db.openQuestion(t);
    const own = waiting.find(x => x.r.ticket === t && x.w.output.asked === q?.round);
    if (!q || !own || !asksRetry(own.w.output.failure)) continue;
    // A step already retried the limit has no retry left: its question stays open for the fix path, never a fourth try.
    const spent = waiting.some(x => (x.w.output.asked === q.round && x.r.ticket === t || (target(x.w.output)?.ticket === t && target(x.w.output).round === q.round)) && handledSince(db, x.r.ticket, x.w.id, 'retry').length >= max);
    if (spent) continue;
    db.tx(() => {
      db.addEntry({ ticket: t, kind: 'note', round: q.round, key: `settled:${t}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${WHY}.` } });
      db.kv(`${CLOSED}${t}:${q.round}`, '1'); // the mark that its steps are to run again
      db.kv(`${POST}${t}:${q.round}`, '1'); // the tracker copy is owed (src/questions.mjs repost)
      db.refreshStage(t);
    });
    closed++;
  }
  // Every step that waits on a question closed by this rule runs again, once: its wait becomes a time of now, which the runner runs as a retry.
  for (const { r, w } of waiting) {
    const o = w.output, at = o.joins ? target(o) : { ticket: r.ticket, round: o.asked };
    if (at?.round == null || o.asked == null && !o.joins || !asksRetry(o.failure) || !closedByRule(db, at.ticket, at.round)) continue;
    const { asked, joins, until, ...rest } = o, sid = w.id, ticket = r.ticket, now = db.now();
    const n = handledSince(db, ticket, sid, 'retry').length + 1;
    db.tx(() => {
      recordHandled(db, { ticket, sid }, 'retry', { run: r.id, n, retryAt: now });
      db.addEntry({ ticket, kind: 'instruction', key: `retry:${r.id}:${sid}:auto${n}`, body: { text: retryText({ n: n - 1, max, error: o.failure.error, failed: o.failure.failed }) } });
      db.setStep(r.id, sid, 'waiting', { ...rest, retryAt: now, kind: 'retry', retry: n, until: time(now) });
      db.refreshStage(ticket);
    });
  }
  return closed;
}

// At engine start: an open question of class other that an agent asked and whose only call is a run again, or a step on the engine machine
// (src/choice-rules.mjs machineStepAsk), closes with a note and its step runs again as one counted try, as a new such question already does
// (src/runner.mjs). Only a question that holds a waiting step of its own round is touched; a pick, a screen stop, an approval, a cap or a
// watch is not. Safe to repeat: a closed question is no longer open.
export function closeMachineAsks(db, policy = DEFAULT_POLICY) {
  const max = policy.unknownTries ?? DEFAULT_POLICY.unknownTries;
  let closed = 0;
  for (const r of db.runsIn('waiting')) {
    const w = db.waitingStep(r.id), o = w?.output, ticket = r.ticket, q = live(db, ticket) ? db.openQuestion(ticket) : null, b = q?.body;
    if (!q || !b || o?.failure || o?.joins || o?.picks || o?.asked !== q.round) continue;
    if (classOf(b.class) !== 'other' || b.picks || b.screen || b.approval || b.cap || b.watch || engineActs(b).length || !machineStepAsk(b)) continue;
    const sid = w.id, error = `the blocked agent asked the owner for a run again or a step on the engine machine: ${String(b.text ?? '').slice(0, 300)}`, now = db.now();
    if (handledSince(db, ticket, sid, 'retry').length >= max) continue;
    const { asked, until, ...rest } = o;
    db.tx(() => {
      db.addEntry({ ticket, kind: 'note', round: q.round, key: `settled:${ticket}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${WHY}.` } });
      db.kv(`${POST}${ticket}:${q.round}`, '1');
      recordFail(db, { ticket, run: r.id, sid, class: 'other', error });
      const n = recordHandled(db, { ticket, sid }, 'retry', { run: r.id, retryAt: now });
      db.addEntry({ ticket, kind: 'instruction', key: `retry:${r.id}:${sid}:auto${n}`, body: { text: retryText({ n: n - 1, max, error, failed: null }) } });
      db.setStep(r.id, sid, 'waiting', { ...rest, retryAt: now, kind: 'retry', retry: n, until: time(now) });
      db.refreshStage(ticket);
    });
    closed++;
  }
  return closed;
}
