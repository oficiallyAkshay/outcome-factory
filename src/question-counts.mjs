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
