// A breaking step is diagnosed from its own run record before the owner is asked "Try again, or drop it?" (owner: breaks are
// diagnosed first). The cause decides who acts:
//  - engine: the fault is in the engine or a runbook (a once-only send-back used up by an earlier round of the same run, a RESULT
//    line of the wrong shape after its resends). One fix ticket is filed under the outcome of the ticket that broke, and the ticket
//    waits on it. No question.
//  - rebase: the pull request branch cannot be brought up to date, or still conflicts after its resolve rounds. The fix is known: the build is sent back
//    once with the rebase and the cause named. A repeat is an engine cause.
//  - rebase, too: GitHub cannot rebase-merge the branch (it holds a merge commit) and the repository allows no squash merge. The build
//    is sent back once to make the branch one commit on top of main. A repeat is an engine cause (a fix ticket).
//  - engine, too: a pull request's checks that still fail after the build's fix rounds, each sent with the failing log (OSS-3372:
//    the answer to a failed check is always to retry, never "Try again or drop it").
//  - engine, too: a private word the build kept after its send-backs (src/questions.mjs cleared): a private word never goes out.
//  - archived: GitHub refused the step because the repository is archived (read only). No try clears it and the engine is not at
//    fault: the step is held with that reason, no fix ticket, no question, and runs again by itself once the repository is open.
//  - owner: the fault is in one of the owner's classes (money, client data, brand, security, release). The question is posted with
//    the cause named.
// Any other fault (no cause found) runs its step again (limits.unknownTries in src/runner.mjs unknownFault), then files an engine fix like an engine cause.
import { faultOf } from './stage.mjs';
import { SEEN_ERROR, SEEN_TRIES } from './seen-build.mjs';
import { isShapeFault } from '../adapters/agent/result.mjs';
import { writeFix } from './fixes.mjs';
import { recordOf, RAISED } from './fault-record.mjs';
import { planWait, applyMove } from './wait-link.mjs';
import { inNoStream } from './router.mjs';
import { WORD_TRIES, WORDS_KEPT } from './questions.mjs';
import { ended, isOpenOutcome } from './board-facts.mjs';
import { NO_REBASE_TEXT, ARCHIVED_TEXT, DRAFT_TEXT } from './error-kind.mjs';
import { ARCHIVED_REASON } from './archived-wait.mjs';
import { handledSince, recordHandled } from './step-fails.mjs';

// A branch the host cannot bring up to date, or a pull request that still conflicts after its resolve rounds (src/runner.mjs CONFLICT_ROUNDS).
// A push the adapter refused because the branch was cut from other history than the remote's default branch (adapters/github.mjs push).
const NOT_ON_MAIN = /^push of \S+ refused: it does not build on \S+/;
const UPDATE_CONFLICT = /cannot update (?:the )?(?:pr|pull request) branch due to conflicts|^merge conflict on pull request \d+/i;
const SENT_BACK = /^([a-z][\w-]*):(.+)$/;
// The key of the one send-back a run gets for a branch GitHub cannot rebase, whichever merge step (arm or wait) met the refusal.
export const noRebaseKey = run => `diagnosed:${run}:no-rebase`;
// The prefix of a merge commit the engine made on a run's branch while it settled a conflict (src/runner.mjs). Such a merge commit
// is no fault of the build: a branch GitHub cannot rebase after it gets a send-back of its own, keyed by that merge.
export const settledMergeKey = run => `settled-merge:${run}:`;
const CHECKS_FAILED = /^checks failed on pull request \d+/i;
const WORDS_KEPT_ERROR = `outbound screen refused: ${WORDS_KEPT}`;

// Each "Try again" of the owner on a step opens a fresh allowance of its once-only send-backs: their keys take the try's tag
// (`<kind>:<run>:<sid>~try<n>`). Before, a retried build found the send-back used and stopped at once, told nothing.
const RETRY = 'retry:';
export const retryTag = (db, ticket, run, sid) => {
  const n = db.keyed(`${RETRY}${run}:${sid}:`).filter(x => x.ticket === ticket).length; // an instruction, or a note when the try went back to this step
  return n ? `~try${n}` : '';
};

// The send-backs that may be given once in this try (refuse keys `<kind>:<run>:<sid><tag>`) and the redo instructions of this run, in the order given.
function record(db, ticket, run, sid) {
  const given = db.entries(ticket, 'instruction'), at = `${run}:${sid}${retryTag(db, ticket, run, sid)}`;
  const once = [], redos = [];
  given.forEach((x, i) => {
    const m = SENT_BACK.exec(x.key ?? '');
    if (!m || ['g', 'answer', 'changed', 'retry'].includes(m[1])) return;
    if (m[1] === 'redo' && m[2].startsWith(`${run}:`)) redos.push({ at: i, text: String(x.body?.text ?? '') });
    else if (m[2] === at || m[2].startsWith(`${at}:`)) once.push({ at: i, kind: m[1], text: String(x.body?.text ?? ''), exact: m[2] === at });
  });
  return { once, redos };
}

// The fault of a step that ended with an answer of the wrong shape after its send-back, in plain words, for the owner's question.
export function shapeCause(db, { ticket, run, sid, error, shape }) {
  if (!shape) return null;
  const last = record(db, ticket, run, sid).once.at(-1);
  const fault = String(error ?? '').replace(/^blocked: /, '').slice(0, 300);
  return last ? `The agent was sent back once to fix this, and its answer still had the fault: ${fault}` : `The agent's answer had the wrong shape: ${fault}`;
}

// What a step told again by the owner's "Try again" must know: the fault of its last try and, for a once-only send-back, what that
// send-back asked the RESULT to hold. The instruction is also the try's mark (retryTag).
export function retryInstruction(db, { ticket, run, sid, failure, where }) {
  const last = failure.shape ? record(db, ticket, run, sid).once.at(-1) : null;
  const text = [`The owner answered "Try again". Your last try of this step ended with this fault: ${String(failure.error ?? '').slice(0, 1500)}`,
    last && `The engine sent your answer back once with this instruction, and it still had the fault. Do what it says before you end, or the step stops again: ${last.text.slice(0, 4000)}`].filter(Boolean).join('\n');
  db.addEntry({ ticket, kind: 'instruction', key: `${RETRY}${run}:${sid}:${where.ticket}:${where.round}`, body: { text } });
}

// The cause of a failed step, read from the run's record: { where, kind, cause } or null when none is found.
export function diagnose(db, { ticket, run, sid, error, kind, class: cls, failed, shape, cause: raised }) {
  if (failed) return null; // the agent said why itself: its own question carries that
  const text = String(error ?? '');
  if (cls && cls !== 'other') return { where: 'owner', kind: cls, cause: `This is in the ${cls} class, which only you decide. ${text.slice(0, 300)}` };
  if (RAISED[raised]) return { where: 'engine', kind: raised, cause: `${RAISED[raised]}: ${text.slice(0, 300)}` };
  if (shape) {
    const { once, redos } = record(db, ticket, run, sid);
    const first = once.find(x => x.exact), redo = first && redos.find(r => r.at > first.at);
    if (redo) {
      const step = sid.split('/').at(-1);
      const screens = db.runInputs(run).filter(i => i.step === step && i.role === 'screens').length;
      return { where: 'engine', kind: `once-only:${first.kind}`, cause: `The ${first.kind} send-back is given once in a run. It was used in an earlier round of this run, and then a redo ran the build again ("${redo.text.slice(0, 120)}"). The same fault in the redo found the send-back used up, so the run stopped${screens ? `, though the build gave its screenshots ${screens} time${screens > 1 ? 's' : ''} earlier in this run` : ''}.` };
    }
  }
  if (text.includes(SEEN_ERROR)) return { where: 'engine', kind: 'no-pictures', cause: `The build changes something the owner sees and gave no pictures after ${SEEN_TRIES} send-backs, the last a fresh try that only takes them: ${text.slice(0, 300)}. The runbook or the picture check does not get the build to its pictures.` };
  if (ARCHIVED_TEXT.test(text)) return { where: 'archived', kind: 'archived', cause: `${ARCHIVED_REASON} on GitHub, so it is read only: ${text.slice(0, 300)}` };
  if (/^invalid result: \$\.(leftOut|faultTest)/.test(text)) return { where: 'engine', kind: 'result-field', cause: `The build's RESULT line left out a field the engine decides from, or gave it the wrong type, after every resend: ${text.slice(0, 300)}. The runbook or the result check does not get the build to give its leftOut list in the shape (part, state, repo).` };
  if (isShapeFault(text)) return { where: 'engine', kind: 'result-shape', cause: `The agent's RESULT line had the wrong shape after every resend: ${text.slice(0, 300)}. The runbook or the result check does not get the agent to a valid line.` };
  if (kind === 'checks-failed' || CHECKS_FAILED.test(text)) {
    const rounds = record(db, ticket, run, sid).redos.filter(r => r.text.startsWith("The pull request's checks failed")).length;
    const why = rounds ? `still failed after ${rounds} fix round${rounds === 1 ? '' : 's'} of the build, each sent with the failing log` : 'failed, and the runbook sends this step back to no build step for a fix round';
    return { where: 'engine', kind: 'checks-failed', cause: `The pull request's checks ${why}: ${text.slice(0, 300)}. The build does not get its branch to green checks.` };
  }
  if (text.startsWith(WORDS_KEPT_ERROR)) return { where: 'engine', kind: 'private-words', cause: `The build was sent each private word back ${WORD_TRIES} times in this run, with its file and the word, and the change still holds one: ${text.slice(text.indexOf('\n') + 1).replace(/\s+/g, ' ').trim().slice(0, 300)}. The runbook or the word screen does not get the build to a clean change, and a private word is never sent out.` };
  if (DRAFT_TEXT.test(text)) return { where: 'engine', kind: 'pr-draft', cause: `The pull request is still a draft and stays one after the engine marked it ready for review, so GitHub refuses the merge: ${text.slice(0, 300)}.` };
  if (NO_REBASE_TEXT.test(text)) {
    const refused = `GitHub cannot rebase the pull request branch onto main (it holds a merge commit), and the repository allows no squash merge: ${text.slice(0, 300)}`;
    const sent = Math.max(db.entrySeq(noRebaseKey(run)), ...db.keyed(`${noRebaseKey(run)}:engine:`).map(x => db.entrySeq(x.key)));
    if (!sent) return { where: 'rebase', kind: 'no-rebase', cause: refused };
    const ours = db.keyed(settledMergeKey(run)).find(x => db.entrySeq(x.key) > sent);
    return ours
      ? { where: 'rebase', kind: 'no-rebase', owner: `${noRebaseKey(run)}:engine:${ours.key.slice(settledMergeKey(run).length)}`, cause: `${refused}. The merge commit ${String(ours.body?.commit ?? '').slice(0, 12)} is the engine's own: it merged main into the branch after the build's send-back` }
      : { where: 'engine', kind: 'no-rebase', cause: `${refused}. The build was sent back once to make the branch one commit on top of main, and GitHub still refuses the merge.` }; // a second refusal is the engine's: a fix ticket, never a question
  }
  if (NOT_ON_MAIN.test(text)) return { where: 'rebase', kind: 'not-on-main', cause: `The branch does not build on the newest main, so nothing was pushed: ${text.slice(0, 300)}` };
  if (UPDATE_CONFLICT.test(text)) return { where: 'rebase', kind: 'update-conflict', cause: `The pull request branch cannot be brought up to date with main because it conflicts: ${text.slice(0, 300)}` };
  return null;
}

// File one engine fix ticket for the cause through the one fix writer (src/fixes.mjs, kind engine) and make the ticket wait on it. The
// fix goes under the outcome of the ticket that broke (its nearest open outcome above, or the ticket itself when it is the outcome),
// on that ticket's own line, and the ticket waits on it with a plain ticket link. An open fix of the same cause in that outcome is
// reused; another outcome files its own. Only a ticket under no open outcome files under the config's `filing.alarms` outcome.
// An engine with no `filing.alarms` outcome files no engine fix: its board holds the user's own project, not the engine's work.
// Returns the fix ticket's id, or null when nothing can be filed (no tracker, no `filing.alarms`, no open outcome to file under, a fix that no work stream
// runs, a ticket that is itself an engine fix) or the wait would close a loop between outcomes: the caller asks.
export async function fileFix(db, { ticket, run, sid, error, found, failed }, adapters = {}, rules = {}) {
  const tracker = adapters.tracker, into = rules.filing?.alarms, home = into?.under ?? null, parentJob = tracker?.parentJob ?? 'review';
  if (!tracker?.create || !home) return null;
  // One fix ticket for a ticket and its step since the step last passed: a second failure is held, never filed again.
  if (sid && handledSince(db, ticket, sid, 'fix').length) return null;
  // An engine fix that breaks never files a fix for itself, so it never waits on itself: it asks.
  if (db.keyed('diagnose:').some(e => e.kind === 'made' && e.body?.id === ticket)) return null;
  const broke = db.ticket(ticket);
  let own = null;
  for (let x = broke, n = 0; x && !own && n < 50; x = x.parent ? db.ticket(x.parent) : null, n++) if (isOpenOutcome(db, x, parentJob)) own = x.id;
  const at = db.ticket(home), fallback = at && !ended(at) ? home : null, under = own ?? fallback;
  if (!under) return null;
  const rec = recordOf(db, run, sid);
  let fix;
  try { ({ id: fix } = await writeFix(db, adapters, found.kind === 'unfinished' ? 'unfinished' : 'engine', { ticket, run, sid, error, found, failed, into, repo: broke?.repo ?? null, under, line: own && own !== ticket ? broke.line ?? null : null, fault: faultOf(error), record: rec?.body ?? null })); } catch (err) {
    if (!err?.noRecord) throw err;
    // A record that is missing or untyped is refused, never filed: one alarm says so, and the step asks the owner as it did before any fix.
    db.alarm({ key: 'fault-record', ticket, text: `no fix ticket filed for ${ticket} step ${sid}: ${String(err?.message ?? err).slice(0, 300)}` });
    return null;
  }
  if (rec && fix) db.patchEntry(rec.key, { fix }); // the record keeps the id of the fix it filed or joined
  if (inNoStream(db, rules.lanes, db.ticket(fix))) {
    db.addEntry({ ticket, kind: 'finding', key: `fix-no-stream:${ticket}:${fix}`, body: { error: `${fix} is filed under ${under}, which no work stream runs, so ${ticket} would wait for it for ever` } });
    return null;
  }
  const p = planWait(db, db.tickets(), home, ticket, fix, { parentJob, plain: !!own }), l = p.link, cur = db.ticket(l.waiter);
  if (!(cur.blockers ?? []).includes(l.blocker)) {
    if (p.problem) {
      db.addEntry({ ticket, kind: 'finding', key: `ring:${ticket}:${l.waiter}:${l.blocker}`, body: { error: `${l.waiter} not linked to wait on ${l.blocker} for the fix ${fix}: ${p.problem}` } });
      return null;
    }
    if (p.move) await applyMove(db, tracker, p.move, `the fix ${fix} waits for it`);
    await tracker.block?.(l.blocker, l.waiter);
    db.upsertTicket({ id: l.waiter, source: cur.source, blockers: [...(cur.blockers ?? []), l.blocker] }, { by: 'engine' });
  }
  db.addEntry({ ticket, kind: 'note', key: `waits-fix:${run}:${sid}:${fix}`, body: { text: found.kind === 'unfinished' ? `Waits for ${fix}. The agent could not finish the step. Cause: ${found.cause}` : `Waits for ${fix}. The step broke on a fault in the engine, not in this work. Cause: ${found.cause}` } });
  if (sid) recordHandled(db, { ticket, sid }, 'fix', { fix });
  return fix;
}
