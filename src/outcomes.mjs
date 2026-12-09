// An outcome: a head ticket that runs the outcome review, and its children. A child is work or a gate (a closing
// ticket, a round review): work holds the review, a gate never does and closes with its outcome.
import { isGate, settled } from './router.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { choiceOf } from './questions.mjs';
import { httpError } from './http-error.mjs';
import { nextId } from '../adapters/tracker/local.mjs';

export const REVIEW_JOB = 'review';
export const REVIEW_ROUNDS = DEFAULT_POLICY.reviewRounds; // the policy default, not a second literal

// The one create verb: a typed goal, an outcome from the app and a tracker's parent all get the review job.
export function createOutcome(db, t, { job } = {}) {
  job ||= REVIEW_JOB;
  return db.upsertTicket({ ...t, parent: null, kind: 'work', job });
}

// Returns { id, title, body, repo }; the first line is the title. With one repo the goal takes it; with several it must name one.
// The id counts goals whose event waits for the controller, so two doors never take one id.
export function planGoal(db, { text, repo = null } = {}, { repos = null } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw httpError(400, 'text is required: what the goal is and when it is done');
  const names = Object.keys(repos ?? {});
  if (repo && names.length && !names.includes(repo)) throw httpError(400, `no repo ${repo}; known: ${names.join(', ')}`);
  if (!repo && names.length > 1) throw httpError(400, `name a repo with --repo: ${names.join(', ')}`);
  const body = text.trim();
  const waiting = new Set(db.pendingEvents().filter(e => e.type === 'goal').map(e => e.ticket));
  return { id: nextId(db, 'G', id => waiting.has(id)), title: body.split('\n')[0].trim().slice(0, 200), body, repo: repo ?? names[0] ?? null };
}

// The controller's step on a goal event (id: the id that event holds). The id is read and written in one transaction
// (BEGIN IMMEDIATE takes the write lock first), so two processes on one database cannot pick the same G-n.
export function addGoal(db, input, { repos = null, job = undefined, id = undefined } = {}) {
  return db.tx(() => {
    const g = planGoal(db, input, { repos });
    return createOutcome(db, { id: id ?? g.id, source: 'local', title: g.title, body: g.body, blockers: [], repo: g.repo }, { job });
  });
}

// A tracker sets its own parents' job.
const OWN_SOURCES = ['ui', 'cli'];

// A head from the engine's own doors with no job, or a job no runbook names (such as 'ongoing'), is an outcome to
// review. With no runbooks known, only a missing job counts.
export function isOutcomeHead(t, runbooks = {}) {
  if (!OWN_SOURCES.includes(t.source) || t.parent || isGate(t)) return false;
  return !t.job || (Object.keys(runbooks).length > 0 && !(t.job in runbooks));
}

// A tick that fails is an alarm and is tried again after the next review; it never fails the review.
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

// Each release is recorded on the outcome, so a retry sends it once. The tracker's release is a projection: one that
// fails is an alarm and is tried again on the next close, never fails the review.
export async function closeOutcome(db, outcome, { tracker } = {}) {
  const gates = db.children(outcome.id).filter(isGate);
  for (const g of gates) if (!settled(g)) db.setIntent(g.id, 'closed');
  const held = new Set([outcome.id, ...gates.map(g => g.id)]);
  const released = [];
  for (const t of db.tickets().filter(t => t.blockers?.length)) {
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

// 'Go on', 'Stop', or null (unanswered, or an answer that matches neither).
export function capDecision(db, outcomeId) {
  const cap = db.entries(outcomeId, 'question').filter(q => q.body?.cap).at(-1);
  const a = cap && db.entries(outcomeId, 'answer').find(x => x.round === cap.round);
  return a ? choiceOf(cap.body, a.body) : null;
}

// The review runs (other than `run`) that wrote work since the owner said go on at the round cap.
export function reviewRounds(db, outcomeId, run) {
  const cap = db.entries(outcomeId, 'question').filter(q => q.body?.cap).at(-1);
  const answered = cap && capDecision(db, outcomeId) === 'Go on';
  const runs = new Set();
  for (const { key } of db.entriesAfter(answered ? db.entrySeq(cap.key) : 0, { ticket: outcomeId, kind: 'made' })) {
    const r = key.match(/^made:(.*):\d+$/)?.[1];
    if (r && r !== run) runs.add(r);
  }
  return runs.size;
}
