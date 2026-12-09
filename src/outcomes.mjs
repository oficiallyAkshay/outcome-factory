// An outcome: a head ticket that runs the outcome review, and its children. A child is work or a gate (a closing
// ticket, a round review): work holds the review, a gate never does and closes with its outcome.
//   createOutcome  the one create verb: a typed goal, an outcome from the app and a tracker's parent all get the review job.
//   tickMet        project a met Done-when line back to the tracker (the lines themselves are read in stage.mjs).
//   planGoal       a typed goal, checked, with the id it will take; the doors send it as a goal event.
//   addGoal        the controller's step on that event: the outcome head G-<n> that runs the review.
//   closeOutcome   the review said met: close the gates and release the blocks the outcome holds on other tickets.
//   reviewRounds   the review rounds that wrote work since the owner last said go on (the round cap counts them).
import { isGate, settled } from './router.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { choiceOf } from './questions.mjs';
import { nextId } from '../adapters/tracker/local.mjs';

export const REVIEW_JOB = 'review';
// The review rounds an outcome may write before it asks its owner whether to go on.
export const REVIEW_ROUNDS = DEFAULT_POLICY.reviewRounds; // the policy default, not a second literal

// Make (or update) an outcome head: no parent, work, and the review job. A new one is ready unless a stage is given;
// an update keeps the stage it has.
export function createOutcome(db, t, { job } = {}) {
  job ||= REVIEW_JOB;
  return db.upsertTicket({ ...(db.ticket(t.id) ? {} : { stage: 'ready' }), ...t, parent: null, kind: 'work', job });
}

// What a typed goal states, checked: { id, title, body, repo }. Its first line is the title; the whole text is the body.
// repos: the config's adapters.repos. With one repo the goal takes it; with several the goal must name one.
// The id is the next free G-<n>, counting goals whose event waits for the controller, so two doors never take one id.
export function planGoal(db, { text, repo = null } = {}, { repos = null } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('text is required: what the goal is and when it is done'), { status: 400 });
  const names = Object.keys(repos ?? {});
  if (repo && names.length && !names.includes(repo)) throw Object.assign(new Error(`no repo ${repo}; known: ${names.join(', ')}`), { status: 400 });
  if (!repo && names.length > 1) throw Object.assign(new Error(`name a repo with --repo: ${names.join(', ')}`), { status: 400 });
  const body = text.trim();
  const waiting = new Set(db.pendingEvents().filter(e => e.type === 'goal').map(e => e.ticket));
  return { id: nextId(db, 'G', id => waiting.has(id)), title: body.split('\n')[0].trim().slice(0, 200), body, repo: repo ?? names[0] ?? null };
}

// A typed goal: a parent ticket G-<n> that runs the outcome review. The controller makes it when it reads the goal
// event a door wrote (id: the id that event holds); the id is read and written in one transaction (BEGIN IMMEDIATE takes
// the write lock first), so two processes on one database cannot pick the same G-n.
export function addGoal(db, input, { repos = null, job = undefined, id = undefined } = {}) {
  return db.tx(() => {
    const g = planGoal(db, input, { repos });
    return createOutcome(db, { id: id ?? g.id, source: 'local', title: g.title, body: g.body, blockers: [], stage: 'ready', repo: g.repo }, { job });
  });
}

// The engine's own doors: the app and the API ('ui') and the command line ('cli'). A tracker sets its own parents' job.
const OWN_SOURCES = ['ui', 'cli'];

// A head that came in through the engine's own doors with no job, or a job no runbook names (such as 'ongoing'):
// an outcome to review. runbooks: the install's runbooks; with none known, only a missing job counts.
export function isOutcomeHead(t, runbooks = {}) {
  if (!OWN_SOURCES.includes(t.source) || t.parent || isGate(t)) return false;
  return !t.job || (Object.keys(runbooks).length > 0 && !(t.job in runbooks));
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
  const runs = new Set();
  for (const { key } of db.entriesAfter(answered ? db.entrySeq(cap.key) : 0, { ticket: outcomeId, kind: 'made' })) {
    const r = key.match(/^made:(.*):\d+$/)?.[1];
    if (r && r !== run) runs.add(r);
  }
  return runs.size;
}
