// An outcome: a head ticket that runs the outcome review, and its children. A child is work or a gate (a closing
// ticket, a round review): work holds the review, a gate never does and closes with its outcome.
import { isGate, settled } from './router.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { lineReviewKey } from './job-kinds.mjs';
export { lineReviewKey };
import { ruling } from './questions.mjs';
import { httpError } from './http-error.mjs';
import { nextId } from '../adapters/tracker/local.mjs';
import { stampKeys, withKey } from './stage.mjs';
import { writeProofs } from './proof-write.mjs';
import { randomUUID } from 'node:crypto';

export const REVIEW_JOB = 'review';
export const REVIEW_ROUNDS = DEFAULT_POLICY.reviewRounds; // the policy default, not a second literal

export function createOutcome(db, t, { job } = {}) {
  job ||= REVIEW_JOB;
  return db.upsertTicket({ ...t, parent: null, kind: 'work', job });
}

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
// input.proofs: the goal's typed proofs ([{ line, proof }]), written on its lines by the one proof writer (src/proof-write.mjs).
export function addGoal(db, input, { repos = null, job = undefined, id = undefined, machines } = {}) {
  return db.tx(() => {
    const g = planGoal(db, input, { repos });
    const t = createOutcome(db, { id: id ?? g.id, source: 'local', title: g.title, body: g.body, blockers: [], repo: g.repo }, { job });
    if (writeProofs(db, t.id, input.proofs, { machines })) return db.ticket(t.id);
    return t;
  });
}

// A goal from the engine's doors (POST /api/goals, the goal command through it) while an outside tracker is connected: the outcome is
// filed in the tracker first and stored under the tracker's id. A tracker that cannot be reached is the answer, with nothing stored;
// the tracker's create is keyed, so the same key sent again files nothing twice. g: the goal planGoal made.
export async function fileGoal(db, tracker, g, { key = null, job, proofs = null, machines, stream = null, teamFrom = null } = {}) {
  if (!tracker?.create || tracker.name !== db.tracker()) throw httpError(409, `this engine cannot reach ${db.tracker()} to file the goal in; nothing is stored`);
  let made;
  try {
    const { refused: _r, unmapped: _u, stage: _s, ...rest } = await tracker.create({ title: g.title, body: g.body, parent: null, job: job || REVIEW_JOB, kind: 'work', repo: g.repo, key: `goal:${key ?? randomUUID()}`, ...(stream && { stream }), ...(teamFrom && { teamFrom }) });
    made = rest;
  } catch (e) { throw httpError(502, `${tracker.name} could not file the goal, and nothing is stored: ${String(e?.message ?? e).slice(0, 200)}`); }
  return db.tx(() => {
    const t = db.ticket(made.id) ?? createOutcome(db, { title: g.title, body: g.body, blockers: [], ...made, repo: made.repo ?? g.repo, source: tracker.name }, { job });
    return writeProofs(db, t.id, proofs, { machines }) ? db.ticket(t.id) : t;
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

// Every Done-when line of an open outcome carries a key, and a child tied before its line had a key gets that key in its title,
// once (a later hand edit that takes it off is his). src/child.mjs still files such a child: one filed with a line under an outcome
// whose lines have no keys yet keeps the line and a title with no key. Both are stored at once and sent to the tracker by sendKeys.
export function keyLines(db, opts = {}) {
  // It reads tickets and lines only (and its own keyed: marks), so a pass after one that wrote nothing, with neither table written
  // since, would write nothing too: the read view keeps that pass until one of them changes (each tick asks, a job's step writes neither).
  // `limit` is the most writes one call makes: a call that reaches it answers 'more', and the caller lets the waiting requests run and
  // calls again. Stamping a whole board at once held every save for about a second (6,400 tickets, 2026-12-28).
  return db.viewMemo ? db.viewMemo(`keyLines:${opts.parentJob ?? REVIEW_JOB}:${opts.limit ?? 0}`, ['tickets', 'lines'], () => keyAll(db, opts)) : keyAll(db, opts);
}
function keyAll(db, { parentJob = REVIEW_JOB, limit = Infinity, budgetMs = Infinity } = {}) {
  let writes = 0;
  const from = performance.now(), full = () => ++writes >= limit || performance.now() - from >= budgetMs; // a write costs what the machine makes it cost: the stretch is held by time too
  const all = db.tickets(), parents = new Set(all.map(t => t.parent).filter(Boolean));
  for (const t of all) {
    if (settled(t) || isGate(t) || !(parents.has(t.id) || t.job === parentJob)) continue;
    if (!db.lines(t.id).length) continue;
    const body = stampKeys(t.body);
    if (body !== t.body) { db.rebody(t.id, body); if (full()) return 'more'; }
  }
  let v = db.board(); // the shared rows as of the last write, read again after each write here: read only
  for (const { id } of all) {
    const t = v.byId.get(id);
    if (t.tie !== 'none' || !Number.isInteger(t.line) || db.kv(`keyed:${id}`) !== null) continue;
    const key = db.lines(t.outcome ?? t.parent).find(l => l.line === t.line)?.key;
    if (!key) continue;
    db.retitle(id, withKey(t.title, key));
    db.kv(`keyed:${id}`, '1');
    v = db.board();
    if (full()) return 'more';
  }
  return true;
}

// The titles and texts the engine changed, sent to the tracker. A ticket the tracker does not own (the app's) needs no send.
// A send that fails is an alarm and is tried again on the next tick. A tracker that can read is read first: a title or text
// changed there since the engine's copy (an edit between two ticks) is pulled and not written over; the next keyLines keys it.
export async function sendKeys(db, tracker, { turn = null, stretchMs = 40 } = {}) {
  let from = performance.now();
  for (const name of db.kvKeys('send:')) {
    if (turn && performance.now() - from >= stretchMs) { await turn(); from = performance.now(); } // a save waits for one stretch of sends, not all of them
    const [, what, id] = name.match(/^send:(title|body):(.+)$/) ?? [];
    const t = id ? db.ticket(id) : null, fn = tracker?.[what === 'title' ? 'setTitle' : 'updateBody'];
    if (t && fn && t.source === tracker.name) {
      try {
        if (tracker.read) {
          const now = await tracker.read(id), was = (() => { try { return db.kvJson(name).was; } catch { return undefined; } })();
          if (!now || (now[what] ?? null) !== was) {
            if (now && now[what] !== undefined) db.upsertTicket({ id, source: t.source, [what]: now[what] });
            db.kvDelete(name); db.clearAlarm(`keys:${id}`); continue;
          }
        }
        await fn.call(tracker, id, t[what]);
      }
      catch (e) { db.alarm({ key: `keys:${id}`, ticket: id, text: `could not write the line keys of ${id}: ${e.message ?? e}` }); continue; }
      db.clearAlarm(`keys:${id}`);
    }
    db.kvDelete(name);
  }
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

// Close an outcome's gates and note the blocks it (or one of its gates) holds on tickets outside it. A tracker gate is closed by
// a status the push writes and reads back (db.setIntent): only a read of the tracker closes it here.
// The blocks stay on the tracker: a ticket whose blocker is done is simply not held by it, and the
// link keeps showing the order the work ran in. Each note is recorded on the outcome once.
export async function closeOutcome(db, outcome, tracker = null) {
  const gates = db.children(outcome.id).filter(isGate);
  for (const g of gates) if (!settled(g)) db.setIntent(g.id, 'closed', tracker);
  const held = new Set([outcome.id, ...gates.map(g => g.id)]);
  const released = [];
  for (const t of db.tickets().filter(t => t.blockers?.length)) {
    if (t.parent === outcome.id || settled(t)) continue;
    for (const b of t.blockers.filter(x => held.has(x))) {
      const key = `released:${b}:${t.id}`;
      if (db.entries(outcome.id, 'released').some(e => e.key === key)) continue;
      db.addEntry({ ticket: outcome.id, kind: 'released', key, body: { blocker: b, ticket: t.id } });
      released.push([b, t.id]);
    }
  }
  return { gates: gates.map(g => g.id), released };
}

export function capDecision(db, outcomeId) {
  const cap = db.entries(outcomeId, 'question').filter(q => q.body?.cap).at(-1);
  const r = ruling(db, outcomeId, cap, ['Go on']);
  // "Stop" with words is no stop: this review run has read them, and the cap is asked about again with what it now wants.
  return r && (r.go || r.stop) ? r.choice : null;
}

// The rounds that wrote work, after the last "Go on" at the cap. A line review (a `linereview:<run>` note) and the whole review
// each have their own count: line n counts only the line reviews that wrote work for line n; the whole review (line null) counts
// only whole reviews.
export function reviewRounds(db, outcomeId, run, line = null) {
  const cap = db.entries(outcomeId, 'question').filter(q => q.body?.cap).at(-1);
  const answered = cap && capDecision(db, outcomeId) === 'Go on';
  const parts = new Set(db.entries(outcomeId, 'note').map(e => e.key));
  const runs = new Set();
  for (const { key, body } of db.entriesAfter(answered ? db.entrySeq(cap.key) : 0, { ticket: outcomeId, kind: 'made' })) {
    const r = key.match(/^made:(.*):\d+$/)?.[1];
    if (!r || r === run || parts.has(lineReviewKey(r)) !== (line !== null)) continue;
    if (line === null || [db.ticket(body?.id)?.line ?? []].flat().includes(line)) runs.add(r);
  }
  return runs.size;
}
