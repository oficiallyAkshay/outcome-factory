// A line that needs only the owner's answer drops its proof (owner ruling): the owner takes the proof off with a reason, and his
// recorded answer on a ticket under the line meets it. A closed ticket with no answer of his never does.
//   - removeLineProof: the one writer. Only the owner; a reason is required; a line with no proof, or already met, is refused.
//   - closeAnswered: on each tick, meets each such line whose done ticket ends on an answer of his (src/inputs.mjs fromOwner, never one the
//     engine decided for him), stored as a waived line with the answer named.
import { fromOwner } from './inputs.mjs';
import { ticketsUnder } from './proof-look.mjs';

export const REASON_MAX = 200;

// `pick` (default true): the line waits for the owner's pick or yes, so his recorded answer meets it. With `pick: false` only the
// line review, or the outcome's review, judges it once its tickets are done.
export function removeLineProof(db, outcome, l, { by, reason, pick = true }) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (by !== 'owner') throw Object.assign(new Error('only the owner removes a proof'), { code: 'owner_only' });
  if (!why) throw Object.assign(new Error('reason is required: why this line needs only the owner\'s answer'), { code: 'no_reason' });
  if (why.length > REASON_MAX) throw Object.assign(new Error(`reason is at most ${REASON_MAX} characters`), { code: 'reason_long' });
  if (!l.proof) throw Object.assign(new Error(`line ${l.line} has no proof to remove`), { code: 'no_proof' });
  if (l.state === 'met') throw Object.assign(new Error(`line ${l.line} is already met`), { code: 'met' });
  db.removeProof(outcome, l.line, { by, reason: why, pick: pick !== false });
}

// His last answer among one ticket's `answers`: never one the engine decided for him (its round has a decision). Null with none.
export const lastOwnAnswer = (answers, decisions) => {
  const decided = new Set(decisions.map(d => d.round));
  return answers.filter(a => fromOwner(a) && !decided.has(a.round)).at(-1) ?? null;
};

// The owner's answer on each done ticket under line `line`, oldest ticket first: { ticket, round }. Only the last answer of a ticket
// counts, and only once the ticket is done: an answer on an open or cancelled ticket (a round turned down, a side question) is no pick.
const answersUnder = (db, outcome, line) => ticketsUnder(db, outcome, line).filter(t => t.stage === 'done' && t.intent !== 'cancelled').flatMap(t => {
  const last = lastOwnAnswer(db.entries(t.id, 'answer'), db.entries(t.id, 'decision'));
  return last ? [{ ticket: t.id, round: last.round }] : [];
});

// Meets the removed-proof lines of `outcome` that have an answer of his. Returns the met line numbers.
export function closeAnswered(db, outcome) {
  const t = db.ticket(outcome);
  if (t?.intent !== 'open' || t.stage === 'done') return [];
  const rows = (db.removedLines().get(outcome) ?? []).filter(l => l.removed.pick !== false).map(l => ({ l, a: answersUnder(db, outcome, l.line)[0] })).filter(x => x.a);
  if (!rows.length) return [];
  const at = db.now();
  db.judgeLines(outcome, `${outcome}#answered-${at}`, rows.map(({ l, a }) => ({ line: l.line, state: 'met', value: 'waived',
    evidence: `Met by the owner's answer on ${a.ticket}, round ${a.round}: its proof was removed (${l.removed.reason})`, method: null, settled: { kind: 'waived', ticket: a.ticket, round: a.round }, at })));
  return rows.map(x => x.l.line);
}
