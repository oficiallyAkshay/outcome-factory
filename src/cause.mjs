// One cause raises one question (owner ruling). A question that code can name the cause of stores it: { kind, key }. Before a ticket
// asks, it looks for another ticket's open question with the same cause, the same class and the same choice labels, and joins it:
// its run (or its blocker wait) takes that answer, and nothing new is asked. The look and the ask are one transaction (the callers
// keep them in one db.tx), so runs that stop at once make one question. A key is never made from the ids of the tickets that wait.
//
// Kinds: break (the repository and the error text with the run id taken out), hand step (the exact list in `commands`), browser
// (src/ask-cause.mjs causeOf), blocker (the blocker's id), billing (the GitHub owner of the repository), sign-in (the app's name, or
// 'keychain': src/sign-in.mjs).
import { causeOf } from './ask-cause.mjs';
import { question } from './until.mjs';
import { holdsOf, HOLDS } from './holds.mjs';
export { holdsOf };

export const SINCE = 'causes-since';
const KINDS = ['break', 'hand step', 'browser', 'blocker', 'billing', 'sign-in'];

// The error text of a break with the run's own id taken out: the run names the asker, not the break.
export const ownText = (error, run) => (run ? String(error).split(run).join('<run>') : String(error));
export const breakKey = (repo, error, run) => `${repo ?? ''}\n${ownText(error, run)}`;

const labelOf = c => String(typeof c === 'string' ? c : c?.label ?? '').trim();
export const labelsOf = choices => (choices ?? []).map(labelOf).filter(Boolean).sort().join('\n');
const classOfBody = body => body?.class ?? 'other';

// The cause a question was stored with (in its body, or in the kv row the first start wrote for an older question).
export function storedCause(db, ticket, q) {
  if (q?.body?.cause) return q.body.cause;
  try { return db.kvJson(`cause:${ticket}:${q?.round}`); } catch { return null; }
}

// The cause of an agent's blocked question, from what code can read in it: a browser (or machine fact), else the commands it hands
// the owner. Null when there is none.
export function blockedCause(q) {
  const c = causeOf(q);
  // A page that turned into a sign-in page in the middle of a run ends the run with the app's name: the same cause as the check before a run.
  const page = c && /^sign-in page: (.+)$/.exec(c);
  if (page) return { kind: 'sign-in', key: page[1] };
  if (c) return { kind: 'browser', key: c };
  const cmds = (q?.commands ?? []).map(x => String(x).trim()).filter(Boolean);
  return cmds.length ? { kind: 'hand step', key: JSON.stringify(cmds) } : null;
}

// The open question of another ticket with this cause, class and choice labels, as { ticket, round }; the oldest one. Null when none.
export function openCause(db, ticket, cause, { cls = 'other', labels = '' } = {}) {
  if (!cause?.key) return null;
  for (const t of db.openQuestionIds()) {
    if (t === ticket) continue;
    const q = db.openQuestion(t), c = storedCause(db, t, q);
    if (c?.kind === cause.kind && c.key === cause.key && classOfBody(q.body) === cls && labelsOf(q.body?.choices) === labels) return { ticket: t, round: q.round };
  }
  return null;
}

// A ticket joins another ticket's open question: a note on it names the question, and holdsOf reads it.
export function joinHold(db, ticket, joins, text) {
  db.addEntry({ ticket, kind: 'note', key: `${HOLDS}${ticket}:${joins.ticket}:${joins.round}`, body: { text } });
}

// The cause of an open question, read again from the question and the step that waits on it (for questions asked before the cause
// was stored). Null when it is of no kind that has a key.
export function causeFor(db, ticket, q) {
  const have = storedCause(db, ticket, q);
  if (have) return have;
  const b = q.body ?? {};
  const blocker = db.keyed(`unstick:${ticket}:${q.round}:`).find(e => e.key.endsWith(':blocker'));
  if (blocker) { const id = (blocker.body.text ?? '').split(': ')[1]; return id ? { kind: 'blocker', key: id } : null; }
  for (const r of db.runsOf(ticket)) {
    const o = db.runSteps(r.id).find(s => s.state === 'waiting')?.output;
    if (o?.failure && o.asked === q.round && !o.failure.failed && !o.failure.shape) return { kind: 'break', key: breakKey(db.ticket(ticket)?.repo ?? null, o.failure.error, r.id) };
  }
  return blockedCause(b);
}

// The kind a question is of when code can tell, whether or not its cause has a key (billing has no key until it is stored).
export function kindFor(db, ticket, q) {
  const c = causeFor(db, ticket, q);
  if (c) return c.kind;
  return db.keyed('billing:').some(e => e.ticket === ticket && e.body?.round === q.round && !e.body?.on) ? 'billing' : null;
}

// At start: open questions with the same cause (and class and choice labels) merge into the oldest. The others close with a note,
// and their tickets (and every ticket that joined them) join the oldest. A repeat finds nothing to merge. Returns the count closed.
export function mergeCauses(db) {
  if (db.kv(SINCE) === null) db.kv(SINCE, String(db.now())); // when this rule first started: questions asked from then on store their cause
  const groups = new Map();
  for (const t of db.openQuestionIds()) {
    const q = db.openQuestion(t), c = q && causeFor(db, t, q);
    if (!c?.key) continue;
    if (!storedCause(db, t, q)) db.kvJson(`cause:${t}:${q.round}`, c); // an older lone question stores its cause too, once; its text stays
    const k = JSON.stringify([c.kind, c.key, classOfBody(q.body), labelsOf(q.body?.choices)]);
    (groups.get(k) ?? groups.set(k, []).get(k)).push({ t, q, c });
  }
  let closed = 0;
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const [keep, ...rest] = list, to = { ticket: keep.t, round: keep.q.round };
    db.tx(() => {
      if (!keep.q.body?.cause) db.kvJson(`cause:${keep.t}:${keep.q.round}`, keep.c);
      for (const x of rest) {
        const held = holdsOf(db, x.t, x.q.round);
        db.addEntry({ ticket: x.t, kind: 'note', round: x.q.round, key: `settled:${x.t}:${x.q.round}`, body: { text: `Question ${x.q.round} is closed with no answer needed: it asked the same as question ${to.round} on ${to.ticket}, which now holds this ticket.` } });
        for (const id of held) {
          if (id !== to.ticket) db.addEntry({ ticket: id, kind: 'note', key: `${HOLDS}${id}:${to.ticket}:${to.round}`, body: { text: `The same cause stopped ${to.ticket}. This ticket waits on question ${to.round} there and takes its answer.` } });
          for (const r of db.runsIn('waiting').filter(r => r.ticket === id)) {
            const w = db.waitingStep(r.id), o = w?.output;
            if (!o || !(o.asked === x.q.round && id === x.t) && !(o.joins?.ticket === x.t && o.joins.round === x.q.round)) continue;
            const { asked, ...rest2 } = o;
            db.setStep(r.id, w.id, 'waiting', { ...rest2, joins: to, until: question(to.ticket, to.round) });
          }
        }
        db.refreshStage(x.t);
        closed++;
      }
    });
  }
  return closed;
}
