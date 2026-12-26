// `outcome-factory questions count --duplicates [--hours N]`: one number for how often one cause raised more than one question. Read only.
// The goal is zero. It adds up four parts, each computed again from the stored questions and the steps that wait on them:
//   1. open questions beyond the first for one cause (same kind, key, class and choice labels);
//   2. causes that got more than one new question after an answer, within the last N hours (default 24);
//   3. open questions of the five kinds (break, hand step, browser, blocker, billing) with no stored cause;
//   4. 1 until one question asked since this rule first started stores a cause.
import { CLOSED_TICKET } from './stage.mjs';
import { causeFor, kindFor, storedCause, labelsOf, SINCE } from './cause.mjs';

const sameKey = (c, q) => JSON.stringify([c.kind, c.key, q.body?.class ?? 'other', labelsOf(q.body?.choices)]);

export function duplicatesCount(db, hours = 24) {
  const open = db.openQuestionIds().map(t => ({ t, q: db.openQuestion(t) }));
  // 1. Open questions beyond the first for one cause.
  const groups = new Map();
  for (const { t, q } of open) { const c = causeFor(db, t, q); if (c?.key) groups.set(sameKey(c, q), (groups.get(sameKey(c, q)) ?? 0) + 1); }
  let n = [...groups.values()].reduce((sum, k) => sum + k - 1, 0);
  // 2. A cause asked again more than once after an answer, inside the window.
  const from = db.now() - hours * HOUR, byCause = new Map();
  for (const e of db.keyed('q:')) {
    const q = { round: e.round, body: e.body }, c = causeFor(db, e.ticket, q);
    if (!c?.key) continue;
    const a = db.entries(e.ticket, 'answer').find(x => x.round === e.round);
    const k = sameKey(c, q);
    (byCause.get(k) ?? byCause.set(k, []).get(k)).push({ at: e.at, answered: a?.at ?? null });
  }
  for (const list of byCause.values()) {
    const first = Math.min(...list.map(x => x.answered ?? Infinity));
    if (list.filter(x => x.at > first && x.at >= from).length > 1) n += 1;
  }
  // 3. Open questions of these kinds with no stored cause.
  n += open.filter(({ t, q }) => kindFor(db, t, q) && !storedCause(db, t, q)).length;
  // 4. No question asked since the rule started stores a cause yet.
  const since = Number(db.kv(SINCE));
  if (!(since > 0) || !db.keyed('q:').some(e => e.at >= since && e.body?.cause)) n += 1;
  return n;
}

// `outcome-factory questions count --retry [--hours N]`: one number for whether the engine still waits on the owner to retry a failed step.
// It counts only records made since the engine first started with the retry rule (kv `retry-rule-since`, src/retry-close.mjs). Four parts:
//   a. failed steps (of a ticket not done or cancelled) of the last N hours with no later retry, hold, pass, linked fix ticket, dated next run or owner-class question of the stored class;
//   b. ticket steps retried more than limits.unknownTries times before a fix ticket or a wait;
//   c. open questions, and questions asked in the last N hours, on a failed step of no owner class (found from the step, whatever the choices say);
//   d. 1 until one failed step has been retried by rule since that time.
// A ticket a person cancelled and a Stop on the outbound screen count nothing.
import { RULE_SINCE } from './retry-close.mjs';
import { ownerClass, OWNER_STOP, lastPass } from './step-fails.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { needOfQuestion, needEnded, asksRound, UNNEEDED_FIRST, UNNEEDED_LAST } from './questions.mjs';
import { holdsOf } from './holds.mjs';
import { HOUR } from './time.mjs';

const ANSWERS = new Set(['retry', 'fix', 'hold', 'park', 'send-back', 'not-on-main-hold', 'conflict-hold']);
export const RETRY_TERMS = { a: 'failed step with no answer', b: 'too many retries', c: 'question on a failed step', d: 'rule not yet seen' };
// The retry count term by term: { a, b, c, d }, each a list of { id: '<ticket> <step>', why }. `retryCount` is the sum of their lengths.
export function retryTerms(db, hours = 24, policy = DEFAULT_POLICY) {
  const now = db.now(), since = Number(db.kv(RULE_SINCE)) || 0, from = Math.max(since, now - hours * HOUR);
  const max = policy?.unknownTries ?? DEFAULT_POLICY.unknownTries;
  // A ticket that is done, cancelled or gone has no step to retry.
  const stopped = t => { const x = db.ticket(t); return !x || CLOSED_TICKET.includes(x.intent) || x.stage === 'done'; };
  const handled = db.keyed('stephandled:').map(e => ({ ...e.body, ticket: e.ticket }));
  const terms = { a: [], b: [], c: [], d: [] };
  const stateOf = (t, step) => {
    const x = db.ticket(t), last = handled.filter(h => h.ticket === t && h.step === step).sort((p, q) => p.at - q.at).at(-1);
    const s = db.runsOf(t).flatMap(r => db.runSteps(r.id)).filter(y => y.id === step).sort((p, q) => (p.at ?? 0) - (q.at ?? 0)).at(-1);
    return `ticket ${x?.stage ?? '?'}/${x?.intent ?? '?'}; step ${s?.state ?? 'none'}; last handled ${last?.how ?? 'never'}`;
  };
  // a. A failed step nothing has answered.
  for (const e of db.keyed('stepfail:')) {
    const f = e.body ?? {}, step = f.step, at = f.at ?? 0;
    if (at < from || stopped(e.ticket) || OWNER_STOP.test(String(f.error ?? ''))) continue;
    const later = handled.filter(h => h.ticket === e.ticket && h.step === step && h.at >= at);
    const dated = db.runsOf(e.ticket).some(r => { const s = db.runSteps(r.id).find(x => x.id === step); return s?.state === 'waiting' && s.output?.until?.kind === 'time' && s.output.until.at > now; });
    const owner = ownerClass(f.class) && db.entries(e.ticket, 'question').some(q => (q.at ?? 0) >= at && q.body?.class === f.class);
    if (!later.some(h => ANSWERS.has(h.how)) && !dated && !owner && lastPass(db, e.ticket, step) <= at) terms.a.push({ id: `${e.ticket} ${step}`, why: `no later retry, hold, pass, fix, dated run or owner question; ${stateOf(e.ticket, step)}` });
  }
  // b. A step retried more than the limit before one fix ticket or one wait, counted since the step last passed (as the runner counts).
  const byStep = new Map();
  for (const h of handled) if (h.at >= since && !stopped(h.ticket) && h.at > lastPass(db, h.ticket, h.step)) (byStep.get(`${h.ticket} ${h.step}`) ?? byStep.set(`${h.ticket} ${h.step}`, []).get(`${h.ticket} ${h.step}`)).push(h);
  for (const [id, list] of byStep) {
    list.sort((p, q) => p.at - q.at);
    const end = list.findIndex(h => h.how === 'fix' || h.how === 'hold');
    const tries = list.slice(0, end < 0 ? list.length : end).filter(h => h.how === 'retry').length;
    if (tries > max) terms.b.push({ id, why: `${tries} retries before any fix or hold, limit ${max}` });
  }
  // c. A question on a failed step of no owner class: open now, or asked in the last N hours.
  const seen = new Map();
  for (const r of db.runsIn('waiting')) {
    const o = db.waitingStep(r.id)?.output, f = o?.failure;
    const at = o?.joins ?? (o?.asked != null ? { ticket: r.ticket, round: o.asked } : null);
    if (f && at && !ownerClass(f.class) && !OWNER_STOP.test(String(f.error ?? '')) && !stopped(r.ticket) && db.openQuestion(at.ticket)?.round === at.round) seen.set(`${at.ticket}:${at.round}`, { id: `${r.ticket} ${db.waitingStep(r.id).id}`, why: `question ${at.ticket} round ${at.round} is open on a failure of no owner class` });
  }
  for (const e of db.keyed('q:')) {
    if (e.at < from || stopped(e.ticket) || seen.has(`${e.ticket}:${e.round}`)) continue;
    const hit = db.runsOf(e.ticket).flatMap(r => db.runSteps(r.id)).find(s => { const o = s.output, f = o?.failure; return f && o.asked === e.round && !o.joins && !ownerClass(f.class) && !OWNER_STOP.test(String(f.error ?? '')); });
    if (hit) seen.set(`${e.ticket}:${e.round}`, { id: `${e.ticket} ${hit.id}`, why: `question round ${e.round} was asked in the window on a failure of no owner class` });
  }
  terms.c = [...seen.values()];
  // d. No failed step has been retried by rule yet.
  if (!handled.some(h => h.how === 'retry' && h.at >= since)) terms.d.push({ id: 'rule', why: 'no failed step has been retried by rule since the rule started' });
  return terms;
}
export const retryCount = (db, hours = 24, policy = DEFAULT_POLICY) => Object.values(retryTerms(db, hours, policy)).reduce((n, l) => n + l.length, 0);
// The listing `questions count --retry --terms` prints: each term with its count and its step ids, then the total.
export const formatTerms = terms => [...Object.entries(terms).flatMap(([k, l]) => [`${k}. ${RETRY_TERMS[k]}: ${l.length}`, ...l.map(x => `\t${x.id}\t${x.why}`)]), String(Object.values(terms).reduce((n, l) => n + l.length, 0))].join('\n');

// `outcome-factory questions` prints one row for each open question, then the count (docs/reference/questions.md). Read at the call, never kept.
// A row: { ticket, round, title, held (tickets it holds), hours (age) }.
export function openRows(db) {
  const now = db.now();
  return db.openQuestionIds().map(ticket => {
    const q = db.openQuestion(ticket);
    return { ticket, round: q.round, title: db.questionView(ticket, q.round)?.text ?? q.body?.text ?? '', held: holdsOf(db, ticket, q.round, { live: true }).length, hours: Math.max(0, Math.floor((now - (q.at ?? now)) / HOUR)) };
  });
}
// The same rows from the pages of `GET /api/questions?state=open`.
export const rowsOfApi = (list, now = Date.now()) => list.map(r => ({ ticket: r.ticket, round: r.round, title: r.text ?? '', held: Array.isArray(r.holds) ? r.holds.length : 1, hours: Math.max(0, Math.floor((now - (r.at ?? now)) / HOUR)) }));
export const formatRows = rows => [...rows.map(r => [r.ticket, r.round, String(r.title).replace(/\s+/g, ' ').trim(), r.held, r.hours].join('\t')), String(rows.length)].join('\n');

// `outcome-factory questions count --unneeded`: one number for the open questions nothing needs. The goal is 0. Read only. Five parts:
//   1. open questions with no stored need;
//   2. open questions of need `ticket` that a failed or blocked step, or an unstick marker, names (their need is a step or a rule);
//   3. open questions asked over 10 minutes ago whose need is over now (`needEnded`, the test the closing pass uses);
//   4. owner-class questions closed with no answer in the last 24 hours (a `settled:` note) whose need still holds, not counting one
//      whose ticket another open question holds;
//   5. 1 when the closing pass did not run in the last 10 minutes, or no question asked since it first ran stores a need.
const TEN_MIN = 600_000;
export function unneededCount(db) {
  const now = db.now(), open = db.openQuestionIds().map(t => ({ t, q: db.openQuestion(t) }));
  let n = 0;
  for (const { t, q } of open) {
    const need = needOfQuestion(db, t, q);
    if (!need) { n++; continue; } // 1
    const named = need.kind === 'ticket' && (db.keyed(`unstick:${t}:${q.round}:`).length > 0
      || db.runsOf(t).some(r => db.runSteps(r.id).some(s => asksRound(s.output, q.round) && (['failed', 'blocked'].includes(s.state) || s.output?.failure))));
    if (named) { n++; continue; } // 2
    if (now - (q.at ?? now) > TEN_MIN && needEnded(db, t, q, need)) n++; // 3
  }
  // 4. Closed with no answer, owner class, and the need still holds.
  const held = new Set(open.flatMap(({ t, q }) => holdsOf(db, t, q.round)));
  for (const e of db.keyed('settled:')) {
    if (e.at < now - 24 * HOUR || held.has(e.ticket)) continue;
    const round = Number(e.key.split(':').at(-1)), q = db.entries(e.ticket, 'question').find(x => x.round === round);
    if (!q || !ownerClass(q.body?.class) || db.entries(e.ticket, 'answer').some(a => a.round === round)) continue;
    const need = needOfQuestion(db, e.ticket, q);
    if (need && !needEnded(db, e.ticket, q, need)) n++;
  }
  // 5. The pass did not run lately, or no question since it first ran stores a need.
  const first = Number(db.kv(UNNEEDED_FIRST)), last = Number(db.kv(UNNEEDED_LAST));
  if (!(first > 0) || !(last > 0) || now - last > TEN_MIN || !db.keyed('q:').some(e => e.at >= first && e.body?.need)) n++;
  return n;
}
