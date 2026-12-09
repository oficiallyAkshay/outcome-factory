// An outcome: a head ticket that runs the outcome review, and its children. A child is work or a gate (a closing
// ticket, a round review): work holds the review, a gate never does and closes with its outcome.
//   createOutcome  the one create verb: a typed goal, an outcome from the app and a tracker's parent all get the review job.
//   doneWhen       the Done-when lines (titles) of a ticket's text, doneWhenDetail with their descriptions; tickLine and tickMet project a met line back to the tracker.
//   closeOutcome   the review said met: close the gates and release the blocks the outcome holds on other tickets.
//   reviewRounds   the review rounds that wrote work since the owner last said go on (the round cap counts them).
import { isGate, settled } from './router.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { choiceOf } from './questions.mjs';

export const REVIEW_JOB = 'review';
// The review rounds an outcome may write before it asks its owner whether to go on.
export const REVIEW_ROUNDS = DEFAULT_POLICY.reviewRounds; // the policy default, not a second literal

// Make (or update) an outcome head: no parent, work, and the review job. A new one is ready unless a stage is given;
// an update keeps the stage it has.
export function createOutcome(db, t, { job } = {}) {
  job ||= REVIEW_JOB;
  return db.upsertTicket({ ...(db.ticket(t.id) ? {} : { stage: 'ready' }), ...t, parent: null, kind: 'work', job });
}

// The engine's own doors: the app and the API ('ui') and the command line ('cli'). A tracker sets its own parents' job.
export const OWN_SOURCES = ['ui', 'cli'];

// A head that came in through the engine's own doors with no job, or a job no runbook names (such as 'ongoing'):
// an outcome to review. runbooks: the install's runbooks; with none known, only a missing job counts.
export function isOutcomeHead(t, runbooks = {}) {
  if (!OWN_SOURCES.includes(t.source) || t.parent || isGate(t)) return false;
  return !t.job || (Object.keys(runbooks).length > 0 && !(t.job in runbooks));
}

// The Done-when lines of a ticket's text: the list items under a "Done when" heading, up to the next heading or a
// blank line after the list, with any checkbox taken off. The text is the tracker's; a tick on it is not a result.
// An indented row under an item that is not itself an item is that item's description (several join with a space).
// doneWhen is the titles; doneWhenDetail is { text, detail } with detail null when the item has none.
export const doneWhen = body => items(String(body ?? '').split('\n')).map(x => x.text);
export const doneWhenDetail = body => items(String(body ?? '').split('\n')).map(x => ({ text: x.text, detail: x.detail }));
function items(rows) {
  const at = rows.findIndex(l => /^\s*(#+\s*)?(done when|kept true when)\b/i.test(l));
  const out = [];
  if (at < 0) return out;
  for (let i = at + 1; i < rows.length; i++) {
    if (/^\s*#/.test(rows[i]) || (out.length && !rows[i].trim())) break;
    const m = rows[i].match(/^\s*[-*]\s*(\[[ xX]\]\s*)?(.+?)\s*$/);
    if (m) out.push({ i, text: m[2], detail: null });
    else if (out.length && /^\s+\S/.test(rows[i]) && !/^\s*\d+[.)]\s/.test(rows[i])) {
      const last = out[out.length - 1];
      last.detail = last.detail ? `${last.detail} ${rows[i].trim()}` : rows[i].trim();
    }
  }
  return out;
}

// The text with Done-when line `line` ticked, when that line still reads `text` and has an open checkbox; else null.
// Nothing else in the text changes.
export function tickLine(body, line, text) {
  const rows = String(body ?? '').split('\n');
  const it = items(rows)[line - 1];
  if (it?.text !== text) return null;
  const ticked = rows[it.i].replace(/^(\s*[-*]\s*)\[ \]/, '$1[x]');
  if (ticked === rows[it.i]) return null;
  rows[it.i] = ticked;
  return rows.join('\n');
}

// Project the met lines to the tracker: each is ticked once per run that judged it (a stable key), and a tick that
// fails is an alarm and is tried again after the next review, never fails the review.
export async function tickMet(db, outcome, { tracker } = {}) {
  if (!tracker?.tick) return;
  for (const l of db.lines(outcome.id).filter(l => l.state === 'met')) {
    const key = `ticked:${outcome.id}:${l.line}:${l.run}`;
    if (db.entries(outcome.id, 'ticked').some(e => e.key === key)) continue;
    try { await tracker.tick(outcome.id, l.line, l.text); }
    catch (e) { db.alarm({ key: `tick:${outcome.id}:${l.line}`, ticket: outcome.id, text: `could not tick line ${l.line}: ${e.message ?? e}` }); continue; }
    db.addEntry({ ticket: outcome.id, kind: 'ticked', key, body: { line: l.line } });
    db.clearAlarm(`tick:${outcome.id}:${l.line}`);
  }
}

// Close an outcome's gates and release the blocks it (or one of its gates) holds on tickets outside it.
// Each release is recorded on the outcome, so a retry sends it once. The tracker's release is a projection:
// one that fails is an alarm and is tried again on the next close, never fails the review.
export async function closeOutcome(db, outcome, { tracker } = {}) {
  const gates = db.tickets('parent=?', outcome.id).filter(isGate);
  for (const g of gates) if (!settled(g)) db.setIntent(g.id, 'closed');
  const held = new Set([outcome.id, ...gates.map(g => g.id)]);
  const released = [];
  for (const t of db.tickets(`blockers != '[]'`)) {
    if (t.parent === outcome.id || settled(t)) continue;
    for (const b of t.blockers.filter(x => held.has(x))) {
      const key = `released:${b}:${t.id}`;
      if (db.entries(outcome.id, 'released').some(e => e.key === key)) continue;
      try { await tracker?.unblock?.(b, t.id); }
      catch (e) { db.alarm({ key: `release:${b}:${t.id}`, ticket: outcome.id, text: `could not release ${t.id} from ${b}: ${e.message ?? e}` }); continue; }
      db.addEntry({ ticket: outcome.id, kind: 'released', key, body: { blocker: b, ticket: t.id } });
      db.clearAlarm(`release:${b}:${t.id}`);
      released.push([b, t.id]);
    }
  }
  return { gates: gates.map(g => g.id), released };
}

// The review runs (other than `run`) that wrote work on the outcome since the owner answered the last round-cap question.
// What the owner decided on the last round-cap question: 'Go on', 'Stop', or null (unanswered, or an answer that matches neither).
export function capDecision(db, outcomeId) {
  const cap = db.entries(outcomeId, 'question').filter(q => q.body?.cap).at(-1);
  const a = cap && db.entries(outcomeId, 'answer').find(x => x.round === cap.round);
  return a ? choiceOf(cap.body, a.body) : null;
}

export function reviewRounds(db, outcomeId, run) {
  const cap = db.entries(outcomeId, 'question').filter(q => q.body?.cap).at(-1);
  const answered = cap && capDecision(db, outcomeId) === 'Go on';
  const from = answered ? db.raw.prepare('SELECT rowid FROM entries WHERE key=?').get(cap.key)?.rowid ?? 0 : 0;
  const runs = new Set();
  for (const { key } of db.raw.prepare(`SELECT key FROM entries WHERE ticket=? AND kind='made' AND rowid > ?`).all(outcomeId, from)) {
    const r = key.match(/^made:(.*):\d+$/)?.[1];
    if (r && r !== run) runs.add(r);
  }
  return runs.size;
}
