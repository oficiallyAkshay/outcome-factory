// `outcome-factory questions count --duplicates [--hours N]`: one number for how often one cause raised more than one question. Read only.
// The goal is zero. It adds up four parts, each computed again from the stored questions and the steps that wait on them:
//   1. open questions beyond the first for one cause (same kind, key, class and choice labels);
//   2. causes that got more than one new question after an answer, within the last N hours (default 24);
//   3. open questions of the five kinds (break, hand step, browser, blocker, billing) with no stored cause;
//   4. 1 until one question asked since this rule first started stores a cause.
import { causeFor, kindFor, storedCause, labelsOf, SINCE } from './cause.mjs';

const HOUR = 3_600_000;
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
//   a. failed steps of the last N hours with no later retry, pass, linked fix ticket, dated next run or owner-class question of the stored class;
//   b. ticket steps retried more than limits.unknownTries times before a fix ticket or a wait;
//   c. open questions, and questions asked in the last N hours, on a failed step of no owner class (found from the step, whatever the choices say);
//   d. 1 until one failed step has been retried by rule since that time.
// A ticket a person cancelled and a Stop on the outbound screen count nothing.
import { RULE_SINCE } from './retry-close.mjs';
import { ownerClass, OWNER_STOP, lastPass } from './step-fails.mjs';
import { DEFAULT_POLICY } from './policy.mjs';

export function retryCount(db, hours = 24, policy = DEFAULT_POLICY) {
  const now = db.now(), since = Number(db.kv(RULE_SINCE)) || 0, from = Math.max(since, now - hours * HOUR);
  const max = policy?.unknownTries ?? DEFAULT_POLICY.unknownTries;
  const stopped = t => db.ticket(t)?.intent === 'cancelled';
  const handled = db.keyed('stephandled:').map(e => ({ ...e.body, ticket: e.ticket }));
  let n = 0;
  // a. A failed step nothing has answered.
  for (const e of db.keyed('stepfail:')) {
    const f = e.body ?? {}, step = f.step, at = f.at ?? 0;
    if (at < from || stopped(e.ticket) || OWNER_STOP.test(String(f.error ?? ''))) continue;
    const later = handled.filter(h => h.ticket === e.ticket && h.step === step && h.at >= at);
    const dated = db.runsOf(e.ticket).some(r => { const s = db.runSteps(r.id).find(x => x.id === step); return s?.state === 'waiting' && s.output?.until?.kind === 'time' && s.output.until.at > now; });
    const owner = ownerClass(f.class) && db.entries(e.ticket, 'question').some(q => (q.at ?? 0) >= at && q.body?.class === f.class);
    if (!later.some(h => h.how === 'retry' || h.how === 'fix') && !dated && !owner && lastPass(db, e.ticket, step) <= at) n++;
  }
  // b. A step retried more than the limit before one fix ticket or one wait.
  const byStep = new Map();
  for (const h of handled) if (h.at >= since && !stopped(h.ticket)) (byStep.get(`${h.ticket}\n${h.step}`) ?? byStep.set(`${h.ticket}\n${h.step}`, []).get(`${h.ticket}\n${h.step}`)).push(h);
  for (const list of byStep.values()) {
    list.sort((a, b) => a.at - b.at);
    const end = list.findIndex(h => h.how === 'fix' || h.how === 'hold');
    if (list.slice(0, end < 0 ? list.length : end).filter(h => h.how === 'retry').length > max) n++;
  }
  // c. A question on a failed step of no owner class: open now, or asked in the last N hours.
  const seen = new Set();
  for (const r of db.runsIn('waiting')) {
    const o = db.waitingStep(r.id)?.output, f = o?.failure;
    const at = o?.joins ?? (o?.asked != null ? { ticket: r.ticket, round: o.asked } : null);
    if (f && at && !ownerClass(f.class) && !OWNER_STOP.test(String(f.error ?? '')) && !stopped(r.ticket) && db.openQuestion(at.ticket)?.round === at.round) seen.add(`${at.ticket}:${at.round}`);
  }
  for (const e of db.keyed('q:')) {
    if (e.at < from || stopped(e.ticket) || seen.has(`${e.ticket}:${e.round}`)) continue;
    const found = db.runsOf(e.ticket).some(r => db.runSteps(r.id).some(s => { const o = s.output, f = o?.failure; return f && o.asked === e.round && !o.joins && !ownerClass(f.class) && !OWNER_STOP.test(String(f.error ?? '')); }));
    if (found) seen.add(`${e.ticket}:${e.round}`);
  }
  n += seen.size;
  // d. No failed step has been retried by rule yet.
  if (!handled.some(h => h.how === 'retry' && h.at >= since)) n += 1;
  return n;
}
