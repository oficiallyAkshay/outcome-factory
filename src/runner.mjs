// The job runner. A job is a typed runbook of code, agent, wait and workflow steps.
// Steps are durable: a finished step never runs again, so a crash resumes at the first unfinished step.
import { awaitsVersion } from './board-facts.mjs';
import { failedReceipts, RECEIPT_BACK } from './evidence-files.mjs';
import { recordStop } from './restart-gate.mjs';
import { assertValid } from './schema.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { readFileSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { methodOf, kindOf as workKind, pathOf, methodFaults, runBody, ASK_METHOD, filesCheck } from './design-method.mjs';
import { isDesign, designFaults, briefFaults, boardFaults, hashesOf, stepsLine, ASK_DESIGN, ASK_EARLY, designJobFor, currentDesign, designPath, lookOwed, designYes, isMatchBack, worksOn, judgesOn, workSession } from './design-gate.mjs';
import { jobUntaken, UNTAKEN } from './router.mjs';
import { layoutOf } from './lanes.mjs';
import { readLook, routable } from './look-route.mjs';
import { designAudit } from './audit-shape.mjs';
import { changeFaults, ASK_CHANGES, keptChanges, pairsOf } from './page-changes.mjs';
import { pictured, unpictured, unpaired, stitched, doubtful, dropCode, lookFaults, ASK_AGAIN, ASK_PAIR, ASK_SHOWS, ASK_SPLIT, ASK_ALIKE, ASK_ALIKE_ONE } from './pictures.mjs';
import { findingsOf, pickQuestion, filePicks, picksOf, pickGated, pickRequired, declaresNoFindings, cutFindings, mendFindings, CUT_BACK, backList, heldWord, withdrawnOf, keepHeld, CHOICES } from './picks.mjs';
import { aboutLook, pushAnswer, takeInstructions, giveInstructions, raise, classOf, answerInstruction, titled, titleFaults, askFaults, ASK_TITLE, sendBack, answeredAsks, pickedBefore, asksWhichFixes, pickClosed, wroteOn } from './questions.mjs';
import { httpError } from './http-error.mjs';
import { choiceFaults, pairFaults, askAgain, isThing, reportFaults, settledFaults, askSettled, engineActs, askEngineAct, machineStepAsk, skipsCheck, SKIP_BACK } from './choice-rules.mjs';
import { typeOfPage, keepPage, PAGE_BACK, PAGE_BYTES, pageLack, PAGE_ASK, changedHtml } from './pages.mjs';
import { run as outboundRun } from '../adapters/outbound.mjs';
import { sleep } from './time.mjs';
import { previewLack } from './preview.mjs';
import { isDocument, keepDocument, documentsOf, lostDocument, textOf } from './documents.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { KEEP_ON_PR, landingText, landsLater, landerOf, holdLanding, endLandWait, landWait, onlyLands, MERGE_WAIT, LAND_MARK, SEEN_MERGED, AFTER_ROUNDS, mergesOf, mergeRecorded } from './landing.mjs';
import { deleteLeftovers } from './leftover-branches.mjs';
import { leavePlace, isAway, placeOf, movedHere } from '../adapters/agent/cells.mjs';
import { REMOTE_GRACE, REWRITE_WHY } from '../adapters/agent/remote.mjs';
import { billingHold, billingKey, inNoStream, settled } from './router.mjs';
import { planWait, applyMove } from './wait-link.mjs';
import { classify, isAgentTimeout, isLocalFault, isRateFault, isServerFault, isStopFault, isTrackerLimit } from './error-kind.mjs';
import { askFailure, failureAnswer, holdFailure, heldFailure } from './failure.mjs';
import { openCause, joinHold, labelsOf, blockedCause } from './cause.mjs';
import { keyOf as notNowKey, isOff as notNowOff, endPutOff as endNotNow, putOff, park } from './not-now.mjs';
import { npmGate, endPutOff, noteAsked, untypedNpmSetup, npmFaults, NPM_BACK, putOffTicket } from './npm-setup.mjs';
import { fault } from './engine-alarm.mjs';
import { causeOf, causeKey, grantedRound, unperformed, askUnperformed } from './ask-cause.mjs';
import { PROOF_JOB } from './proof-read.mjs';
import { REPORT_JOB } from './report.mjs';
import { WAITING_JOB } from './waiting.mjs';
import { keyless, CANCEL_CAUSES, ticketOver, FINISHED_RUN } from './stage.mjs';
import { createHash } from 'node:crypto';
import { seenAsk, seenFaults, hasMock, SEEN_BACK } from './seen-build.mjs';
import { needsOwner } from './build-findings.mjs';
import { recordFailedStep, recordFault } from './fault-record.mjs';
import { ownerClass, OWNER_STOP, handledSince, heldUntil, recordFail, recordHandled, retryText, isVerdict, sameFails, SAME_SHAPE_FAILS } from './step-fails.mjs';
import { diagnose, fileFix, retryTag, retryInstruction, shapeCause } from './diagnose.mjs';
import { releaseAsk, releaseCame } from './release-wait.mjs';
import { time, question, event, backoff as capped } from './until.mjs';
import { QUIET, farRuns, quietUntil, quietFault, quietCame } from './quiet-wait.mjs';
import { LOOK, namesOwner, OWNER_BACK, ownerQuestion } from './look-again.mjs';
import { holdArchived, stillArchived, archivedUntil } from './archived-wait.mjs';
import { dropForeignPr } from './pr-home.mjs';
import { walkEndChecks, mergeTargets, noteProof, redosOf } from './end-checks.mjs';
import { parkHere } from './status-write.mjs';
import { heldAt } from './spread.mjs';
import { errorText } from './error-text.mjs';

export { mergeTargets };

const typeOf = typeOfPage;
// The question a pick makes when its repository is not in the config.

const repoQuestion = ({ title, repo, known = [] }, again = false) => ({
  need: { kind: 'ticket' },
  quoted: true,
  text: 'File under which repository?',
  body: `${again ? 'Your answer did not name a repository in the list. ' : ''}The finding "${title}" names ${repo}, and the config does not list it. Pick one.`,
  choices: known.map(label => ({ label, description: `The finding is filed as work in ${label}.` })), class: 'other', suggestion: known[0], evidence: [`${title}: names repository ${repo}`],
});

// The repository paths a ticket's text names: words with a slash or a file extension, never a link.
const namedPaths = text => [...new Set(String(text).split(/[\s`'"()<>,;]+/)
  .map(w => w.replace(/[.:]+$/, '')).filter(w => !w.includes('://') && /^[\w.-]+(\/[\w.-]*)*$/.test(w) && (w.includes('/') || /\w\.[a-z]{1,5}$/i.test(w))))];



// The kind of a step's error decides retry or stop: transient (the step waits and tries again), conflict and checks-failed (the run goes
// back to fix them), billing (the repository takes no new work until the owner answers), refused (a push the remote turned away),
// silent (hung) or fatal. An adapter sets the kind on its error; an error with none is fatal.
export const kindOf = classify;

export const backoff = (n, base = DEFAULT_POLICY.stepBackoff, max = DEFAULT_POLICY.stepBackoffMax) => capped(n, base, max);

// The one send-back of a class other question with no choices (live, 2026-12-22: one reached the owner with its own answer as its suggestion).
export const OTHER_BARE = 'Your question has class other and no choices, so the engine did not show it to the owner. Take your own suggestion if it is right: do the work, record the call and why in your result, and end done. '
  + 'Else end blocked again with "choices", each {"label","description"} with "undoable": true when it can be undone and "needsOwner": true when it needs the owner. '
  + 'If you ask again with no choices, mark the suggestion itself with "undoable" and "needsOwner": the engine takes it only when it is undoable and needs nothing from the owner; else the owner is asked.';

// A saved output that lost its shape to the cap: a later step never reads it as whole.
export const isCut = out => out?.truncated === true && typeof out.head === 'string';

// The fault a step gives when an earlier step's output is cut. Before, a review's apply step read a cut list of child tickets
// as a list, and failed with "outputs.children.map is not a function".
export function refuseCut(outputs, reader) {
  const [id, out] = Object.entries(outputs ?? {}).find(([, v]) => isCut(v)) ?? [];
  if (id === undefined) return;
  throw Object.assign(new Error(`step ${reader} did not run: the saved output of the earlier step ${id} is cut (it was ${out.bytes} bytes, and only its first ${out.head.length} characters were kept), so it cannot be read whole. Nothing was judged or written on the cut output.`), { kind: 'fatal' });
}

const CUT_FLOOR = 256; // a text is never cut shorter than this
const shorten = (v, max, cut, path = '') => (typeof v === 'string' ? (v.length > max ? (cut.push(path), `${v.slice(0, max)} [cut: ${v.length - max} more characters]`) : v)
  : Array.isArray(v) ? v.map((x, i) => shorten(x, max, cut, `${path}[${i}]`))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x, max, cut, path ? `${path}.${k}` : k)])) : v);

// An agent's answer over the cap keeps its shape, because a later step reads its fields as data (a verdict, lines, a branch): only
// its long texts are cut, each to one shared length, and `cutTexts` names them. Its lists and fields are never cut, so an answer whose data alone
// passes the cap is kept over the cap. An answer that is no object keeps its first characters, and no step reads it as whole (isCut).
// Only an agent's answer is cut: a code step's output is the engine's own data, which a later step reads whole.
function capOutput(out, cap = DEFAULT_POLICY.outputCap) {
  if (out === undefined) return null;
  const json = JSON.stringify(out);
  if (json === undefined || json.length <= cap) return out ?? null;
  const bytes = Buffer.byteLength(json);
  if (typeof out !== 'object' || Array.isArray(out)) return { truncated: true, bytes, head: (typeof out === 'string' ? out : json).slice(0, cap) };
  for (let max = cap; ; max = Math.floor(max / 2)) {
    const cut = [], short = shorten(out, Math.max(max, CUT_FLOOR), cut);
    if (max <= CUT_FLOOR || JSON.stringify(short).length <= cap) return cut.length ? { ...short, truncated: true, bytes, cutTexts: cut } : out;
  }
}

// A run's runbook with every runbook it reaches through workflow steps copied in (`children`), so a resume after an
// edit or a delete of a child runbook runs the steps the run started with.
export function bundleOf(runbooks, job) {
  const top = runbooks?.[job];
  if (!top) return top;
  const children = {};
  const walk = rb => { for (const s of rb.steps ?? []) if (s.kind === 'workflow' && !children[s.workflow] && runbooks[s.workflow]) { children[s.workflow] = runbooks[s.workflow]; walk(runbooks[s.workflow]); } };
  walk(top);
  return Object.keys(children).length ? { ...top, children } : top;
}

// A call that never settles must not hold its lane slot for ever (the heartbeat keeps its claim alive): past `limit` ms
// it fails with an error of `kind` (transient: the step waits and tries again). No limit (0 or none) leaves the call as it is.
// A step's time limit cuts the run's work: one `stopped` entry (db.cutRun). Never throws: it runs in a timer.
const cutByLimit = (db, run) => { try { db.cutRun(run, 'step-limit'); } catch { /* the entry is a count, never a reason to fail */ } };
export async function withDeadline(call, limit, what, onLate, kind = 'transient', mark = {}) {
  if (!(limit > 0)) return call();
  limit = Math.min(limit, 2 ** 31 - 1); // a larger timer delay fires after 1 ms
  let stuck;
  try {
    return await Promise.race([call(), new Promise((_, no) => { stuck = setTimeout(() => { onLate?.(); no(Object.assign(new Error(`${what} did not finish within ${Math.round(limit / 1000)} s`), { kind, ...mark })); }, limit); })]);
  } finally { clearTimeout(stuck); }
}

export async function runJob(db, { run, runbook, ticket, runbooks = {}, code = {}, waits = {}, adapters = {}, rules = {}, shouldStop = () => false, policy = {}, cap = policy.outputCap ?? DEFAULT_POLICY.outputCap, resumes = policy.resumes ?? DEFAULT_POLICY.resumes, scope = '', designJob = null, layout = null }) {
  // A stored run of an older design runbook goes on with the current one, so the pick is built and checked. Steps it did stay done.
  if (isDesign(runbook) && !currentDesign(runbook) && currentDesign(runbooks.design)) runbook = runbooks.design;
  // `children` is the run's own copy of the runbooks it reaches (bundleOf), not a runbook field.
  assertValid('runbook', (({ children, ...rb }) => rb)(runbook));
  const outputs = {};
  await dropForeignPr(db, { run, runbook, ticket, adapters, scope });
  if (!scope && designJob) {
    const r = await routeLook(db, { run, runbook, ticket, designJob, adapters, rules, policy, layout });
    if (r) return r;
  }
  for (const step of runbook.steps) {
    // A nested run of a runbook is scoped to the step that runs it, so a runbook twice in one run keeps two sets of rows.
    const sid = `${scope}${runbook.id}/${step.id}`;
    let prior = db.step(run, sid);
    // A read step whose saved output an older engine cut runs again: the run goes on with the whole list (steps.mjs, reads).
    if (prior?.state === 'done' && isCut(prior.output) && step.kind === 'code' && code[step.run]?.reads) { db.setStep(run, sid, 'redo'); prior = db.step(run, sid); }
    if (prior?.state === 'done') { outputs[step.id] = prior.output; continue; }
    // The owner refused the look (unapproved, below): only the report is left.
    if (isDesign(runbook) && step.run !== 'tracker.comment' && Object.values(outputs).some(o => o?.declined)) { db.setStep(run, sid, 'done', { skipped: true }); outputs[step.id] = { skipped: true }; continue; }
    // A move held back for an open pull request is applied once that pull request has merged (the wait before this step is done).
    const mergeWaits = runbook.steps.filter(s => s.until === 'github.pr.merged');
    if (!scope && db.meta(`moveto:${run}`) && mergeWaits.length && mergeWaits.every(s => db.step(run, `${runbook.id}/${s.id}`)?.state === 'done')) {
      return applyRepoMove(db, { run, sid, ticket, to: db.meta(`moveto:${run}`), reason: 'its pull request has merged', adapters });
    }
    // A pick question an earlier run of this ticket asked, and whose run was withdrawn or ended before the owner answered: this run
    // takes it over, so the owner's picks are filed and not handed to a new agent session as an instruction (OSS-2487, 2026-12-12).
    if (!prior && step.kind === 'agent') { const held = orphanPick(db, ticket.id, run); if (held) prior = { state: 'waiting', output: { picks: held } }; }
    if (shouldStop()) return { state: 'interrupted', step: sid };
    // A failure held with no question (it could not be asked, it failed the same way after "Try again", or a new engine version came,
    // src/until.mjs) runs its step again once its hold time has come. Before, the job asked again, found the answer, and held again.
    if (prior?.state === 'waiting' && prior.output?.failure && prior.output.asked == null && !prior.output.joins) {
      // The step stays waiting until the hold holdFailure wrote has passed, whatever its kind and however often the run is woken.
      const until = prior.output.until;
      if (until?.kind === 'time' && until.at > db.now()) return { state: 'waiting', step: sid, retryAt: until.at };
      db.setStep(run, sid, 'redo');
      prior = db.step(run, sid);
    }
    // A failed step waits on the owner (src/failure.mjs): "Drop it" ends the run, any other answer runs the step again with his words.
    if (prior?.state === 'waiting' && prior.output?.failure) {
      const said = failureAnswer(db, ticket.id, prior.output);
      if (!said) return { state: 'waiting', step: sid, ...(prior.output.joins ? { joins: prior.output.joins } : { asked: prior.output.asked }) };
      const { failure } = prior.output;
      if (said.ask) return askFailure(db, { ticket: ticket.id, run, sid, ...failure }, adapters, rules);
      if (said.drop) {
        db.setStep(run, sid, 'failed', { ...failure, dropped: true });
        return { state: 'failed', step: sid, error: failure.error, kind: failure.kind ?? 'fatal', class: failure.class ?? 'other', dropped: true }; // the stop record keeps the failure
      }
      // An answer on another ticket reaches this ticket's agent as its own instruction.
      if (said.where.ticket !== ticket.id) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `answer:${ticket.id}:${said.where.ticket}:${said.where.round}`, body: { text: answerInstruction(db.entries(said.where.ticket, 'question').find(x => x.round === said.where.round)?.body?.text, said.choice, said.words, db, said.where.ticket) } });
      // "Try again" on a step that sends work back to an agent step (onConflict, onFail) starts a new agent round with the failure and his
      // words, and the redo count starts again from his answer; before, the wait only looked again and asked again in seconds.
      const back = step.onConflict ?? step.onFail;
      if (back && !failure.failed) {
        const r = redo(db, { run, runbook, ticket, step, sid, scope, to: back, owner: `redo:${run}:${sid}:retry:${said.where.ticket}:${said.where.round}`,
          text: `The step failed and the owner asked you to try again. ${failure.error}${said.words ? `\nThe owner said: ${said.words}` : ''}` });
        if (r) {
          // The agent step it goes back to gets its once-only send-backs again too; the redo text above already names the fault.
          db.addEntry({ ticket: ticket.id, kind: 'note', key: `retry:${run}:${scope}${runbook.id}/${back}:${said.where.ticket}:${said.where.round}`, body: { text: `The owner's "Try again" sent the work back to step ${back}, with its send-backs given again.` } });
          return r;
        }
      }
      retryInstruction(db, { ticket: ticket.id, run, sid, failure, where: said.where }); // names the fault, and opens fresh send-backs
      db.setStep(run, sid, 'redo'); // its retry and cut-off counts start again
      prior = db.step(run, sid);
    }
    // A step held because its repository is archived (src/archived-wait.mjs) looks again: it stays held while GitHub says archived.
    if (prior?.state === 'waiting' && prior.output?.archived) {
      const hub = (() => { try { return adapters.githubFor?.(ticket) ?? adapters.github; } catch { return null; } })();
      if (await stillArchived(hub)) { db.setStep(run, sid, 'waiting', { ...prior.output, until: archivedUntil(db) }); return { state: 'waiting', step: sid, archived: true }; }
      db.setStep(run, sid, 'redo');
      prior = db.step(run, sid);
    }
    // A ticket no longer waits to look again (src/look-again.mjs): a step left in such a wait, or one whose wait the engine ended at
    // start (src/until.mjs endOldHolds marks it `ended`), ends done with the reason it waited for, and the agent never runs again for it.
    // The Done when line's proof reads what it waited for (live, 2026-12-23: a merged fix waited 720 minutes for what its proof read).
    if (prior?.state === 'waiting' && (prior.output?.look || (step.kind === 'agent' && prior.output?.ended === true))) {
      // A run that waited for time while a person or a setup step was what it lacked ends as a question to the owner, never in silence
      // (live, 2026-12-27: three runs said "only time can change that" for a missing file and key, an owner's yes, and a count of tickets).
      // A run that waited for a ticket waits for that ticket. The question holds the run's own words; its answer ends the step.
      const was = prior.output;
      if (was.look && !was.settled && !scope) {
        const t = was.thing, why = String(was.look.reason ?? '').replace(/\s+/g, ' ').trim(), blocker = t?.type === 'ticket' ? db.ticket(t.id) : null;
        if (blocker && !settled(blocker)) {
          db.setStep(run, sid, 'waiting', { ended: true, settled: true, thing: t, reason: why, until: { kind: 'ticket', ticket: t.id } });
          return { state: 'waiting', step: sid };
        }
        // A wait whose words name a hand step of his (his yes, approval, sign-in) asks him once with the real question. Any other wait
        // (a machine, a file, a count) ends done by rule, and the line's proof reads the rest: no question with one choice or a stock one.
        if ((!t || t.type === 'time') && namesOwner(why)) {
          const q = ownerQuestion(why, ticket.id);
          const round = await raise(db, ticket.id, { need: { kind: 'step', step: sid }, ...q }, adapters, rules);
          db.setStep(run, sid, 'waiting', { ended: true, settled: true, asked: round, question: q.text, reason: why, until: question(ticket.id, round) });
          return { state: 'waiting', step: sid, asked: round };
        }
      }
      // Only "Nothing missing" ends the step done. Any other answer (the other choice or free words) means work was missing: the agent runs
      // the step again with his words, and never waits for time again (live, 2026-12-28: "try again" ended a run done in 2 seconds).
      if (was.settled && was.asked != null && step.kind === 'agent') {
        const said = failureAnswer(db, ticket.id, was);
        if (said && !said.drop && String(said.choice ?? '').trim().toLowerCase() !== 'nothing missing') {
          const r = redo(db, { run, runbook, ticket, step, sid, scope, to: step.id, owner: `redo:${run}:${sid}:look:${said.where.round}`,
            text: `You ended this step waiting for time to pass (${String(was.reason ?? '').slice(0, 500)}), and the owner answered that work is missing${said.words ? `: ${said.words}` : ' and told you to try again'}. Do the work now. Do not wait for time again: end done, or with the real fault.` });
          if (r) return r;
        }
      }
      const o = { status: 'done', result: String(prior.output.look?.reason || prior.output.reason || 'its wait ended: a ticket no longer waits') };
      db.setStep(run, sid, 'done', o); outputs[step.id] = o; continue;
    }
    // The once-only send-backs of this try (src/diagnose.mjs retryTag): each "Try again" of the owner gives them once more.
    const at = `${run}:${sid}${retryTag(db, ticket.id, run, sid)}`;
    const ctx = { db, run, ticket, outputs, runbook, key: `${run}/${sid}`, step: { ...step.with, ...step } };
    // The agent before it landed the change as far as its checks: the run waits for them at the check of the landing, with no agent.
    if (!scope && step.kind === 'agent' && onlyLands(step) && landWait(db, run)) { db.setStep(run, sid, 'done', { skipped: true }); outputs[step.id] = { skipped: true }; continue; }
    // A step with `when` runs only when that code check says yes; else it is done with nothing to give.
    if (step.when) {
      const go = code[step.when];
      if (!go) throw new Error(`no code step: ${step.when}`);
      // A landing the check just sent back is not on main: that check read GitHub a moment ago, and it is not asked again.
      // 'test': a send-back an older engine gave for a fault fix's test, which the merge no longer waits for.
      const back = db.entries(ticket.id, 'instruction').findLast(x => x.key.startsWith(`redo:${run}:`))?.body?.landing;
      const sent = prior?.state === 'redo' && onlyLands(step) && !!back && back !== 'test';
      let due = sent;
      if (!sent) try { due = await go(ctx); }
      catch (e) {
        // A read that faults is held on this step like any fault of it; what a waiting step already waits for stays beside the new time.
        if (isLocalFault(e)) throw e;
        if (kindOf(e) !== 'transient' || !transientLeft(prior, policy, e)) return failStep(db, run, sid, e, rules.classes);
        const r = holdTransient(db, { run, sid, prior, e, policy });
        if (prior?.state === 'waiting') db.setStep(run, sid, 'waiting', { ...prior.output, ...db.step(run, sid).output });
        return r;
      }
      if (!due) { db.setStep(run, sid, 'done', { skipped: true }); outputs[step.id] = { skipped: true }; continue; }
    }
    if (step.kind === 'wait') {
      const r = await waitStep(db, { run, sid, step, ctx, prior, ticket, runbook, scope, waits, adapters, rules, policy });
      if (r) return r;
      outputs[step.id] = db.step(run, sid)?.output ?? true; continue;
    }
    // A step that ended with findings waits for the owner's picks: the answer files them, then the step ends with its own output.
    if (prior?.state === 'waiting' && prior.output?.picks) {
      const r = await pickAnswer(db, { run, sid, step, prior, ticket, runbook, scope, adapters, rules });
      if (r.state) return r;
      outputs[step.id] = r.output; continue;
    }
    const limit = (step.retries ?? 0) + 1 + resumes;
    if (step.kind !== 'workflow' && prior?.state === 'running' && prior.attempts >= limit) {
      const error = `step cut off ${prior.attempts} times`;
      db.setStep(run, sid, 'failed', { error });
      // The record of this failure too (src/fault-record.mjs): the step failed from the engine's own count, so no error was thrown.
      recordFailedStep(db, { ticket: ticket.id, run, sid, e: error, found: { where: 'engine', kind: 'step-cut-off' } });
      return { state: 'failed', step: sid, error };
    }
    // A ticket the tracker already closed stays done while the run finishes.
    if (step.kind !== 'workflow' && db.ticket(ticket.id)) db.refreshStage(ticket.id);
    if (prior?.state === 'waiting' && prior.output?.asked) {
      const a = db.entries(ticket.id, 'answer').find(x => x.round === prior.output.asked);
      // An answer of Move it to <repository> is kept when the pull request of this ticket has merged: the agent here would only end the
      // ticket done with the other repository's half left over. The ticket takes the label and starts again there with what is left.
      const moveTo = a && !prior.output.push && !scope && db.pr(run) != null && mergeRecorded(db, run, ticket.id)
        ? repoKey(/^\s*move it to\s+(.+?)\s*\.?\s*$/i.exec(String(a.body?.choice ?? ''))?.[1], rules.repos ?? [], rules.repoInfo) : null;
      if (moveTo && moveTo !== (db.ticket(ticket.id)?.repo ?? ticket.repo)) {
        db.addEntry({ ticket: ticket.id, kind: 'note', key: `move-answer:${run}:${a.round}`, body: { text: `The owner answered Move it to ${moveTo} after the pull request of this ticket merged, so the move is kept.` } });
        return applyRepoMove(db, { run, sid, ticket, to: moveTo, reason: 'the owner answered Move it to it, and the pull request here has merged', adapters });
      }
      const told = a && prior.output.push ? pushAnswer(db, ticket.id, a.round) : null;
      if (told) {
        // A no needs the unpushed commits written again, which only this machine allows.
        const no = !told.includes(LAND_MARK);
        if (no) leavePlace(db, run, REWRITE_WHY);
        giveInstructions(db, ticket.id, run, sid, [`answer:${ticket.id}:${a.round}`]); // these words stand for the plain answer
        db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `push-answer:${ticket.id}:${a.round}`, body: { text: told, ...sessionOf(db, ticket.id, run, step.id), ...(no && { rewrites: true }) } });
      } else if (a) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `answer:${ticket.id}:${prior.output.asked}`, body: { text: answerInstruction(prior.output.question, a.body?.choice, a.body?.text, db, ticket.id) } });
    }
    // A blocked step that joined another ticket's question (the same missing browser) takes that answer as its own instruction.
    const joined = prior?.state === 'waiting' && !prior.output?.failure ? prior.output?.joins : null;
    if (joined) {
      const a = db.entries(joined.ticket, 'answer').find(x => x.round === joined.round);
      if (a) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `answer:${ticket.id}:${joined.ticket}:${joined.round}`, body: { text: answerInstruction(prior.output.question, a.body?.choice, a.body?.text, db, joined.ticket) } });
    }
    // A step that waited for a self-updating tool's release (src/release-wait.mjs) is told what the updater pass read, and asks no second wait.
    const released = prior?.state === 'waiting' && prior.output?.release?.read !== undefined ? prior.output.release : null;
    if (released) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `release:${run}:${sid}`, body: { text: releaseCame(released) } });
    // A step that waited for a moment with no run on the other machine (src/quiet-wait.mjs) looks again: it waits on while one is in
    // progress there, and is told when none is.
    const quiet = prior?.state === 'waiting' && step.kind === 'agent' ? prior.output?.quiet : null;
    if (quiet) {
      if (farRuns(db, run).length) { db.setStep(run, sid, 'waiting', { ...prior.output, until: quietUntil(db) }); return { state: 'waiting', step: sid, quiet }; }
      db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `quiet:${run}:${sid}:${quiet.n}`, body: { text: quietCame() } });
    }
    let tries = 0, lands = false; // lands: the agent of this start was told to land its work
    const dirOf = async () => adapters.agent?.dir?.({ run, ticket });
    // Findings held while the agent was asked for their pictures: a second pass that fails or reports none never loses them.
    const heldKey = `pick-pictures:${at}`;
    // An open pick sent back at engine start for its Before and After pictures (src/picks.mjs, reaskForPairs) holds them the same way.
    // So does every other send-back of a result whose list is the owner's to pick (a part not done, a cut finding, a branch that holds
    // commits): an audit sent back for a part of its Done when gave a new list, and 2 of its first 3 findings were gone with no word.
    const holds = [heldKey, `pick-pairs:${run}:${sid}`, `undone:${at}`, `cut-findings:${at}`, `no-change:${at}`];
    const held = () => { const e = db.entries(ticket.id, 'instruction').findLast(x => holds.includes(x.key) && x.body?.note); return e ? JSON.parse(e.body.note) : null; };
    const askPicks = async (found, out, shots) => {
      const round = await raise(db, ticket.id, pickQuestion(found, { repo: ticket.repo, shots }), adapters, rules);
      db.setStep(run, sid, 'waiting', { picks: { round, out }, until: question(ticket.id, round) });
      return { state: 'waiting', step: sid, asked: round };
    };
    // Every answer of the wrong shape goes back to the agent session that gave it, with the reason (the agent adapter's resume): the
    // agent keeps its context and redoes nothing. A fresh agent started for a send-back once redid a finished 2-hour run.
    // The choices of a question that went back for its pictures are held the same way: a choice the next question leaves out, and
    // does not withdraw, is asked as first given. A question with a choice the held set lacks is a new question: nothing is added.
    const memo = { choices: null };
    const choicesHeld = () => memo.choices ?? (e => (e?.body?.note ? JSON.parse(e.body.note).choices ?? null : null))(db.entries(ticket.id, 'instruction').findLast(x => x.key === `ask-split:${at}` || x.key?.startsWith(`ask-pictures:${at}:`)));
    // A new run (placed again, handed to another machine or withdrawn) of a step the ticket holds waits out the hold the retry rule wrote:
    // the wait is the ticket's and the step's, not the run's, so no place and no handoff starts the step before it ends.
    if (!prior && step.kind === 'agent') {
      const at = heldUntil(db, ticket.id, sid, DEFAULT_POLICY.recheck);
      if (at > db.now()) { db.setStep(run, sid, 'waiting', { held: 'hold', until: time(at) }); return { state: 'waiting', step: sid, retryAt: at }; }
    }
    const refuse = (key, text, extra = {}) => db.addEntry({ ticket: ticket.id, kind: 'instruction', key, body: { text, ...sessionOf(db, ticket.id, run, step.id), ...extra } });
    // Each redo of this run (a conflict or failed checks sends the build again) opens its once-only send-backs of the answer's shape again
    // (as src/end-checks.mjs undoneBack does): a send-back used up by an earlier round never stops the redo's own fault. Redos are bounded.
    const redoTag = () => redoTagOf(db, ticket.id, run);
    // Why the step starts (src/db.mjs START_WHY): from what it was left in, then a send-back or a retry. Only a start anew counts toward a loop.
    let taken = []; // the keys of the instructions the agent of this step was last started with
    let why = { running: 'restart', interrupted: 'resume', waiting: 'answer', redo: 'redo', failed: 'retry' }[prior?.state] ?? 'first';
    for (;;) {
      // A run that left its place (leavePlace) goes on only into a place the controller gives it (src/place.mjs goOn): it
      // waits here, which gives its cell back, and the controller's resume asks for a free one like any waiting run's.
      if (step.kind === 'agent' && movedHere(db, run)) {
        db.setStep(run, sid, 'waiting', { until: time(db.now()), movedHere: true });
        return { state: 'waiting', step: sid, movedHere: true };
      }
      db.setStep(run, sid, 'running');
      db.startedStep(run, sid, why);
      // Part-way: the step answered and waited for news, or its answer was sent back. After any other start (a restart or a fault may have
      // cut it before its prompt was sent) earlier steps may have worked since, so the session needs the whole prompt.
      const waited = prior?.output?.asked || prior?.output?.joins || prior?.output?.quiet || prior?.output?.release;
      const anew = !(why === 'send-back' || (why === 'answer' && waited));
      why = 'send-back';
      try {
        let out, live = null, since = null, landing = null;
        lands = false;
        if (step.kind === 'code') {
          const fn = code[step.run];
          if (!fn) throw new Error(`no code step: ${step.run}`);
          if (step.command) db.recordInputs(run, step.id, { command: step.command });
          // A step that never settles must not hold its lane slot for ever (its heartbeat keeps the claim alive): it
          // fails after its own `timeout` or the policy's step timeout. A step with a command has its own kill at
          // that time, so this runs a little later.
          const limit = step.timeout ? step.timeout * 1000 : policy.stepTimeout;
          out = await withDeadline(() => fn(ctx), limit > 0 ? limit + (step.command ? Math.min(limit, 10_000) : 0) : 0, `step ${step.id}`, () => cutByLimit(db, run), 'fatal');
        } else if (step.kind === 'agent') {
          if (!adapters.agent) throw new Error('no agent adapter');
          // The owner's words on a look are read before the agent starts: an outage of that read is retried with no agent run.
          // A change he asked for goes straight back to the draw step: an ask step can draw nothing, so it failed on it (live, 2026-12-29).
          if (isDesign(runbook) && step.id === 'ask') {
            const owed = await lookOwed(db, ticket.id, sid, adapters.agent.complete && ((...x) => adapters.agent.complete(...x)));
            const back = owed?.verdict === 'change' ? changeBack(db, { run, runbook, ticket, step, sid, scope }, owed) : null;
            if (back) return back;
          }
          // Ticket text that changed since the run's last agent step is read again: this step gets the new text and a
          // note says so. Nothing started is cancelled.
          live = db.ticket(ticket.id) ?? ticket;
          const lastBrief = db.runInputs(run).filter(i => i.role === 'brief').at(-1);
          if (lastBrief && String(db.blob(lastBrief.hash)?.data) !== `${live.title ?? ''}\n${live.body ?? ''}`)
            db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `changed:${run}:${sid}:${live.updated}`, body: { text: 'The ticket text changed since your last step. Read the new text above and change your work to match it.' } });
          taken = [];
          const instructions = takeInstructions(db, ticket.id, run, sid, taken);
          // Only send-backs pending: the step resumes the session they name. Any other news (an answer, a changed ticket) starts fresh.
          const pending = db.entries(ticket.id, 'instruction').filter(x => taken.includes(x.key));
          let resume = pending.length && pending.every(x => x.body.session) ? pending.at(-1).body.session : undefined;
          // A step that goes on in an earlier step's session (`session`: that step's id) gets its whole prompt in that session.
          let follows = !resume && step.session ? sessionOf(db, ticket.id, run, step.session).session : undefined;
          // A design run has one working session, and it alone decides where a working step goes on, whatever session a send-back names.
          const work = worksOn(runbook, step.id) ? workSession(db, ticket.id, run) : null;
          const mine = sessionOf(db, ticket.id, run, step.id).session;
          if (work) {
            // Only the new lines go to a step that answered there and goes on part-way, or that a send-back starts again. Every other start
            // sends the whole prompt: after another step's work, or with a changed ticket text, a line alone does not say what to do.
            const goes = mine === work && pending.length > 0 && !pending.some(x => x.key.startsWith('changed:')) && (!anew || pending.some(x => /^(redo|look-change):/.test(x.key)));
            resume = goes ? work : undefined;
            follows = goes ? undefined : work;
          }
          // A step that judges goes on only in a session it answered from itself: it never sees how the work was made.
          if (judgesOn(runbook, step.id)) { follows = undefined; if (resume !== mine) resume = undefined; }
          // News, not a refusal of this step's own answer: the agent reads other words with it (adapters/agent/cli.mjs sendBackPrompt).
          const goesOn = !!work && pending.some(x => !x.body.session || /^(redo|look-change|answer|n|release|quiet):/.test(x.key));
          // The run package carries the kept lessons of the ticket's scope and the recent merges on the paths its text
          // names (a failed read leaves them out; the run goes on); lessons the agent returns are proposed for its repository.
          // An outcome review has no repository of its own: its run package then holds no recent merges.
          const hub = (() => { try { return adapters.githubFor?.(ticket) ?? adapters.github; } catch { return null; } })();
          const merges = await mergesOnce(db, run, hub, namedPaths(`${live.title ?? ''}\n${live.body ?? ''}`));
          // How this step's work reaches main: the agent lands it itself, or ends first for a look at it (src/landing.mjs).
          landing = scope ? null : landingText(db, { runbook, step, ticket: live, run, rules, branch: branchFor(ticket.id, adapters.agent.branchPrefix) });
          if (landing) endLandWait(db, run); // the agent goes on: what the engine waited for is over
          const does = landing?.startsWith(LAND_MARK) ? { ...step, lands: true } : step;
          lands = does.lands === true;
          const ownMs = adapters.agent.limitMs?.(does);
          const agentLimit = Number.isFinite(ownMs) ? ownMs : step.timeout ? step.timeout * 1000 : policy.stepTimeout;
          // A run placed on the other machine waits past the limit as long as its remote call does, and a minute more: the job service
          // there stops the job at the same limit, saves its edits and pushes them, and only then does the step go on here from them.
          // Cut at the limit here, the job was cancelled first and the run went back there (live, 2026-12-22).
          const farGrace = isAway(db, run) || adapters.agent.remoteSlots?.receiver ? REMOTE_GRACE + 60_000 : 0;
          // A deadline that fires aborts the agent's process group, so a retry never runs beside a live agent.
          const stop = new AbortController();
          // The base branch tip on the remote before and after the step: a move with no merged pull request is an agent's
          // own push (a hook skipped with --no-verify). The run stops with a fault; a failed read checks nothing. A base that takes
          // changes only through pull requests, from everybody, cannot get such a push: nothing is read.
          const closed = await closedBase(hub);
          const baseAt = closed ? null : await Promise.resolve(hub?.baseHead?.()).catch(() => null);
          let threw = null;
          since = db.entrySeq();
          try { out = await withDeadline(() => adapters.agent.run({ db, runbook, step: does, index: step.index, ticket: live, run, outputs, instructions, landing, resume, follows, ...(goesOn && { goesOn }), lessons: db.lessonsFor(ticket).map(l => l.text), merges, signal: stop.signal }), agentLimit > 0 ? agentLimit + 2 * (policy.killGrace ?? DEFAULT_POLICY.killGrace) + farGrace : 0, `agent step ${step.id}`, () => { cutByLimit(db, run); stop.abort(); }, 'transient', { agentTimeout: true }); }
          catch (err) { threw = err; }
          const baseNow = baseAt ? await Promise.resolve(hub.baseHead()).catch(() => baseAt) : baseAt;
          const own = baseNow !== baseAt && hub?.directPaths?.length ? await Promise.resolve(dirOf().then(d => d && hub.ownCommits?.(d, baseAt))).catch(() => []) ?? [] : [];
          const stray = baseNow !== baseAt ? await Promise.resolve(hub.strayOnBase?.(baseAt, baseNow, { own })).catch(() => []) ?? [] : [];
          if (stray.length) {
            const way = hub?.directPaths?.length ? ` (a commit only under ${hub.directPaths.join(', ')} is allowed: repository setting directPaths)` : ' (the repository setting directPaths names paths a job may push straight to the base)';
            const text = `the base branch moved during agent step ${step.id} without a merged pull request (${baseAt} to ${baseNow ?? 'deleted'}): ${stray.slice(0, 5).join(', ')}${way}`;
            db.alarm({ key: `base-moved:${run}:${sid}`, ticket: ticket.id, text });
            return failStep(db, run, sid, Object.assign(new Error(text), { kind: 'fatal', faultCause: 'base-moved', notThrown: true }), rules.classes);
          }
          // The guard refused the push of a landing for a protected path: the owner is asked, and the agent starts again with his answer.
          if (does.lands && (!threw || threw.waiting || threw.blocked || threw.failed)) {
            const asked = await askPush(db, { run, sid, step, ticket, runbook, adapters, rules, hub, proof: (out ?? threw)?.proof });
            if (asked) return asked;
          }
          if (threw) throw threw;
          for (const text of Array.isArray(out?.lessons) ? out.lessons : []) if (typeof text === 'string' && text.trim())
            db.keepLesson({ text: text.slice(0, 300), scope: ticket.repo ? `repo:${ticket.repo}` : 'all', source: run });
          giveInstructions(db, ticket.id, run, sid, taken);
          // A step on another machine pushes only its own branch: leftover branches it names are deleted here, by the rules of src/leftover-branches.mjs.
          if (Array.isArray(out?.deleteBranches) && out.deleteBranches.length && hub?.branchFacts) out = { ...out, branchesKept: await deleteLeftovers(db, hub, out.deleteBranches, { prefix: adapters.agent?.branchPrefix ?? 'of/' }) };
        } else if (step.kind === 'workflow') {
          const child = runbooks[step.workflow];
          if (!child) throw new Error(`no runbook: ${step.workflow}`);
          const res = await runJob(db, { run, runbook: child, ticket, runbooks, code, waits, adapters, rules, shouldStop, policy, cap, resumes, scope: `${sid}>` });
          if (res.state !== 'done') return res;
          out = res.outputs;
        }
        const c = { db, run, sid, at, step, runbook, ticket, adapters, rules, cap, out, outputs, landing, live, since, heldKey, refuse, dirOf, held, askPicks, capOutput };
        const walked = await walkEndChecks(c);
        if (walked.again) continue;
        if (walked.fail) return failStep(db, run, sid, walked.fail, rules.classes);
        if (walked.end) return walked.end;
        const owed = isDesign(runbook) && step.id === 'ask' ? await unapproved(db, { run, runbook, ticket, step, sid, scope, adapters, out: c.out, seal: outputs.seal, refuse }) : null;
        if (owed?.again) continue;
        if (owed?.fail) return failStep(db, run, sid, owed.fail, rules.classes);
        if (owed) return owed;
        db.setStep(run, sid, 'done', c.out);
        outputs[step.id] = c.out;
        break;
      } catch (e) {
        if (isLocalFault(e)) throw e;
        noteProof(db, ticket, `${run}:${step.id}`, e?.proof);
        // The sign-in check set this step waiting on the question of its app (src/sign-in-live.mjs): no failed try.
        if (e?.signedOut && step.kind === 'agent') return { state: 'waiting', step: sid };
        // The agent ends behind other tickets: they become its blockers, in the tracker and on the board, and the run is withdrawn,
        // so the ticket reads ready, held by them, and its next run carries on from this branch. Nothing is asked.
        // The agent waits for a condition, not for tickets (src/quiet-wait.mjs): this run alone is held and looks again by itself.
        // The tickets it may also name get no link.
        // A ticket never waits to look again (src/look-again.mjs): a build that asks for it ends done with its reason, the way the
        // landing's wait for checks ends below, and the line's proof reads what still runs. A reason that says the owner must answer is
        // no wait for time: it goes back once, then opens his question (namesOwner).
        if (e?.waiting?.condition === LOOK && step.kind === 'agent') {
          if (namesOwner(e.waiting.reason)) {
            if (refuse(`wait-owner:${at}${redoTag()}`, OWNER_BACK)) continue;
            const q = ownerQuestion(e.waiting.reason, ticket.id);
            const round = await raise(db, ticket.id, { need: { kind: 'step', step: sid }, ...q }, adapters, rules);
            db.setStep(run, sid, 'waiting', { asked: round, question: q.text, until: question(ticket.id, round) });
            return { state: 'waiting', step: sid, asked: round };
          }
          const o = { status: 'done', result: String(e.waiting.reason ?? '') };
          db.setStep(run, sid, 'done', o); outputs[step.id] = o;
          break;
        }
        // The agent waits for its checks: the run goes on to the check of the landing, which starts it again to finish when
        // GitHub says that something ended (src/landing.mjs). One whose text said nothing of landing gets it at the first look.
        if (e?.waiting?.condition === MERGE_WAIT && step.kind === 'agent' && !scope && landsLater(runbook, step)) {
          // The agent takes its pull request through to the merge and keeps its slot: one that ends its turn for the checks is sent back once, in the same session.
          if (lands && refuse(`wait-merge:${at}${redoTag()}`, KEEP_ON_PR)) continue;
          const o = { status: 'done', result: String(e.waiting.reason ?? ''), landing: true };
          if (lands) holdLanding(db, run);
          // The agent did what it was told as far as its checks. Left as not given, a send-back for checks that failed at an older commit led
          // every later round, and the agent merged main into a green branch, which started all its tests again (live, 2026-12-28).
          giveInstructions(db, ticket.id, run, sid, taken);
          db.setStep(run, sid, 'done', o); outputs[step.id] = o;
          break;
        }
        if (e?.waiting?.condition != null && step.kind === 'agent') {
          const fault = quietFault(db, run, { condition: e.waiting.condition, remote: adapters.agent?.remoteSlots });
          if (fault) {
            if (refuse(`wait-quiet:${at}${redoTag()}`, `You ended with status waiting and "waitsFor", but ${fault}. Go on with the work, or end with another status. Send the whole RESULT line again.`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the agent waits for a condition, and ${fault}`), { kind: 'fatal', shape: true }), rules.classes);
          }
          const q = { n: (quiet?.n ?? 0) + 1, reason: String(e.waiting.reason ?? '').slice(0, 500) };
          db.addEntry({ ticket: ticket.id, kind: 'note', key: `waits-quiet:${run}:${sid}:${q.n}`, body: { text: `Waits for a moment with no run in progress on the other machine${q.reason ? `: ${q.reason}` : ''}. Only this ticket is held; nothing is linked.` } });
          db.setStep(run, sid, 'waiting', { quiet: q, until: quietUntil(db) });
          return { state: 'waiting', step: sid, quiet: q };
        }
        if (e?.waiting && step.kind === 'agent') {
          let on = [...new Set(e.waiting.on.filter(b => typeof b === 'string' && b.trim() && b !== ticket.id).map(b => b.trim()))];
          if (!on.length) {
            if (refuse(`wait-on:${at}${redoTag()}`, 'You ended with status waiting and named no ticket to wait for. Give "waitsOn": the ids of the tickets this one waits for, or end with another status. Send the whole RESULT line again.')) continue;
            return failStep(db, run, sid, Object.assign(new Error('the agent waits and names no ticket to wait for'), { kind: 'fatal', shape: true }), rules.classes);
          }
          // A done or cancelled ticket holds nothing: a wait on it only puts the ticket back in line at once, again and again (live,
          // 2026-12-23: 65 withdrawals of one ticket). The wait keeps the open tickets only; with none open the agent gets the state of
          // each named ticket and where its result is, once, and then the step fails and asks (no new run).
          const gone = [], still = [];
          for (const b of on) {
            const t = await adapters?.tracker?.read?.(b) ?? db.ticket(b);
            (t && ticketOver(t) && !awaitsVersion(db, db.ticket(b)) ? gone : still).push(b);
          }
          if (gone.length && !still.length) {
            const state = gone.map(b => {
              const prs = db.eventsOf([b]).filter(x => x.type === 'pr.merged').map(x => x.payload?.number).filter(Boolean);
              return `${b} is already done or cancelled${prs.length ? `, its result is in merged pull request ${prs.join(', ')}` : ', find its result on the main branch'}`;
            }).join('; ');
            if (refuse(`wait-closed:${at}${redoTag()}`, `You ended with status waiting, but every ticket you named is already done or cancelled, so a wait would end at once. ${state}. Nothing holds you: read that result and go on with the work, or end with the real fault. Send the whole RESULT line again.`)) continue;
            // The same closed wait again is no fault of the engine to stop on: the tickets it names are over, so what it waited for has
            // happened. The step is held for one recheck and starts again, asking nothing (live, 2026-12-31: a build stopped after 3 closed waits).
            db.addEntry({ ticket: ticket.id, kind: 'note', key: `wait-closed-held:${run}:${sid}${redoTag()}`, body: { text: `The agent waited on ${gone.join(', ')}, which are already done or cancelled. The step starts again after a short hold; nothing is asked.` } });
            const until = db.now() + DEFAULT_POLICY.recheck;
            db.setStep(run, sid, 'waiting', { held: 'hold', until: time(until) });
            return { state: 'waiting', step: sid, retryAt: until };
          }
          on = still;
          // A wait on a ticket in no work stream would never end (live, 2026-12-18: a run filed its prerequisite with no parent and
          // waited a day on it). It is refused here, where the wait is written; the tracker's read is newer than the board's row.
          const loose = [];
          for (const b of on) {
            const t = await adapters?.tracker?.read?.(b) ?? db.ticket(b);
            if (t && !ticketOver(t) && inNoStream(db, rules.lanes, t)) loose.push(b);
          }
          if (loose.length) {
            const under = ticket.parent ?? ticket.id;
            if (refuse(`wait-stream:${at}${redoTag()}`, `${loose.join(', ')} is in no work stream, so nothing would ever run it and this wait would never end. In the tracker, set its parent to ${under}, then send the whole RESULT line again.`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the agent waits on ${loose.join(', ')}, which no work stream runs`), { kind: 'fatal', shape: true }), rules.classes);
          }
          // A ticket it needs under another outcome links the two outcomes, so the whole outcome waits (src/ring.mjs waitLink); inside
          // one outcome the ticket waits on it. A nit under the fix outcome moves to the other outcome instead, and the link there is
          // a ticket link (src/wait-link.mjs). Nor a wait that would make outcomes wait on each other (live, 2026-12-19: a run's wait
          // closed a ring across outcomes).
          let held = db.tickets();
          const links = [], moves = [], home = rules.filing?.alarms?.under ?? adapters?.home ?? null;
          for (const b of on) {
            const p = planWait(db, held, home, ticket.id, b, { parentJob: adapters?.tracker?.parentJob });
            if ((held.find(x => x.id === p.link.waiter)?.blockers ?? []).includes(p.link.blocker)) { links.push(p.link); continue; }
            if (p.problem) {
              if (refuse(`wait-ring:${at}${redoTag()}`, `This ticket cannot wait on ${b}: ${p.problem}, so neither could finish. The step that needs ${b} belongs under the later outcome: end with another status and say so, then send the whole RESULT line again.`)) { held = null; break; }
              return failStep(db, run, sid, Object.assign(new Error(`the agent waits on ${b}, and ${p.problem}`), { kind: 'fatal', shape: true }), rules.classes);
            }
            links.push(p.link);
            if (p.move) moves.push(p.move);
            held = p.after;
          }
          if (!held) continue;
          for (const m of moves) await applyMove(db, adapters?.tracker, m, `${ticket.id} waits for ${on.join(', ')}`);
          for (const l of links) {
            const cur = db.ticket(l.waiter);
            if ((cur.blockers ?? []).includes(l.blocker)) continue;
            await adapters?.tracker?.block?.(l.blocker, l.waiter);
            db.upsertTicket({ id: l.waiter, source: cur.source, blockers: [...(cur.blockers ?? []), l.blocker] }, { by: 'engine' });
          }
          const whole = links.filter(l => l.waiter !== ticket.id).map(l => `${l.waiter} waits on ${l.blocker}`);
          const outcomeNote = `${whole.length ? `. A ticket it needs sits under another outcome, so the whole outcome waits: ${[...new Set(whole)].join(', ')}` : ''}${moves.length ? `. ${moves.map(m => `${m.id} moved under ${m.to}`).join(', ')}, so the wait is a ticket link` : ''}`;
          db.addEntry({ ticket: ticket.id, kind: 'note', key: `waits:${run}:${sid}`, body: { text: `Waits for ${on.join(', ')}${e.waiting.reason ? `: ${String(e.waiting.reason).slice(0, 500)}` : ''}${outcomeNote}` } });
          db.setStep(run, sid, 'done', { waitsOn: on, ...(whole.length ? { links } : {}) });
          return { state: 'withdrawn', step: sid, on, by: 'waits' };
        }
        // The work belongs in another repository: the ticket takes that repo label (here and in the tracker) and the run is withdrawn,
        // so the ticket starts again there from that repository's main. Nothing is asked (owner, 2026-12-12: wrong-repo stops are a class).
        if (e?.moved && step.kind === 'agent') {
          const known = rules.repos ?? [];
          const to = repoKey(e.moved.repo, known, rules.repoInfo);
          if (!to || to === ticket.repo) {
            const why = !to ? `"${e.moved.repo ?? ''}" is not a repository this engine runs` : `the ticket is already in ${to}`;
            if (refuse(`move-to:${at}${redoTag()}`, `You ended with status moved, but ${why}. The repositories are: ${known.join(', ') || 'none'}. Give "repo" as one of them, or end with another status. Send the whole RESULT line again.`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the agent moves the ticket and ${why}`), { kind: 'fatal', shape: true }), rules.classes);
          }
          // A move straight back to the repository the ticket just left is refused: noted once on the card, and one question names both.
          if (bounceOf(db, ticket, to)) {
            const here = db.ticket(ticket.id)?.repo ?? ticket.repo;
            db.addEntry({ ticket: ticket.id, kind: 'note', key: `move-refused:${ticket.id}:${to}:${here}`, body: { text: `A move back to ${to} was refused: the ticket moved from ${to} to ${here} and nothing has changed since. It stays in ${here}.` } });
            const q = { text: `Which repository owns this work: ${here} or ${to}?`, body: `The ticket moved from ${to} to ${here}, and the run there said ${to} owns the work. The two steps point at each other, so the move back was refused and the ticket stays in ${here}.\nMove it to ${to} and it starts again there. Keep it in ${here} and it starts again here.`,
              choices: [{ label: `Keep it in ${here}`, description: `The ticket stays in ${here} and starts again there.` }, { label: `Move it to ${to}`, description: `The ticket moves to ${to} and starts again there; the move is allowed once.` }],
              class: 'owner', suggestion: `Keep it in ${here}`, evidence: [`The ticket moved from ${to} to ${here}; the next run asked to move it back.`] };
            const r = await askBlocked(db, Object.assign(new Error('the move back was refused'), { kind: 'fatal', blocked: true, question: q }), { run, sid, at, step, ticket, adapters, rules, refuse, dirOf, choicesHeld, memo, runbook, outputs });
            if (r.again) continue;
            return r;
          }
          // An open pull request of this run is followed to its merge first (or closed, when the step says its work is not wanted):
          // the move is applied once it has merged, so the ticket never leaves a pull request with nothing that arms it (OSS-5254).
          const open = await openPull(db, { run, ticket, adapters, scope });
          if (open) {
            if (e.moved.notWanted) {
              await open.hub.closePr(open.n, `Closed: the work of this pull request is not wanted. ${e.moved.notWanted}`);
              db.addEntry({ ticket: ticket.id, kind: 'note', key: `pr-closed:${run}:${open.n}`, body: { text: `Pull request ${open.n} was closed, as the step said its work is not wanted: ${e.moved.notWanted}` } });
            } else {
              db.meta(`moveto:${run}`, to);
              db.addEntry({ ticket: ticket.id, kind: 'note', key: `moved-later:${run}:${sid}`, body: { text: `The work moves to ${to}${e.moved.reason ? `: ${String(e.moved.reason).slice(0, 500)}` : ''}. Pull request ${open.n} is open, so it is armed and followed to its merge first.` } });
              db.setStep(run, sid, 'done', { movedLater: to, pr: open.n });
              outputs[step.id] = { movedLater: to, pr: open.n };
              break;
            }
          }
          return applyRepoMove(db, { run, sid, ticket, to, reason: e.moved.reason, adapters });
        }
        // A question of how a version of a self-updating tool reaches its machine is no question: the step waits for the next
        // updater pass (src/release-wait.mjs), which reads the version back and resumes it. Nothing is posted.
        const release = e?.blocked && step.kind === 'agent' && !released ? releaseAsk(e.question, rules.updaters) : null;
        if (release) {
          db.addEntry({ ticket: ticket.id, kind: 'note', key: `waits-release:${run}:${sid}`, body: { text: `Waits for ${release.tool} ${release.version} on ${release.machine}: its updater brings it, so nothing is asked. ${String(e.question.text).slice(0, 300)}` } });
          db.setStep(run, sid, 'waiting', { release, question: e.question.text, until: event('release-wait', { recheck: false }) });
          return { state: 'waiting', step: sid, release };
        }
        if (e?.blocked && e.question?.text) {
          const r = await askBlocked(db, e, { run, sid, at, step, ticket, adapters, rules, refuse, dirOf, choicesHeld, memo, runbook, outputs });
          if (r.again) continue;
          return r;
        }
        // A failed result says why, what was tried and what the agent recommends: a bare one is asked for once (src/failure.mjs).
        if (e?.failed && step.kind === 'agent' && !(e.failed.tried && e.failed.suggestion)
          && refuse(`fail-lacks:${at}${redoTag()}`, `You ended with status failed (${String(e.failed.reason ?? '').slice(0, 1500)}) and left out ${[!e.failed.tried && 'what you tried ("tried")', !e.failed.suggestion && 'what you recommend ("suggestion")'].filter(Boolean).join(' and ')}. Try the work again; if you still cannot finish it, end failed with "result" (why), "tried" and "suggestion".`)) continue;
        // A push refused for old history: the branch is of an older history of the repository and is never pushed. The run's worktree goes,
        // the old branches move aside, and the run goes back to its first agent step, which starts from the remote main. No fault, no question.
        if (e?.oldHistory && !scope && typeof adapters.agent?.restartFromMain === 'function') {
          const moved = await adapters.agent.restartFromMain({ run, ticket }).catch(() => null);
          const to = moved ? runbook.steps.find(s => s.kind === 'agent')?.id : null;
          const back = to && redo(db, { run, runbook, ticket, step, sid, scope, to, fault: 'old-history', text: 'The branch of this run held old history of the repository, so nothing was pushed and the branch was dropped. Start again from the remote main and do the work again.' });
          if (back) return back;
        }
        if (kindOf(e) === 'transient' && transientLeft(prior, policy, e))
          return holdTransient(db, { run, sid, prior, e, policy });
        const waiting = step.kind === 'agent' ? held() : null;
        if (waiting) return await askPicks(waiting.found, waiting.out, waiting.shots);
        if (e?.sendBack) {
          const to = step.kind === 'agent' ? step.id : builderBefore(runbook, step);
          const back = to && redo(db, { run, runbook, ticket, step, sid, scope, to, text: e.sendBack, owner: e.ownerKey, rewrites: !!e.rewrites });
          if (back) return back;
        }
        // A fault that already names its cause (a private word the build kept after its send-backs) is diagnosed at once: no retry, no redo.
        if (e?.final) return failStep(db, run, sid, e, rules.classes);
        if (tries++ < (step.retries ?? 0)) { why = 'retry'; continue; }
        if (step.kind === 'code' && step.onFail) {
          const r = redo(db, { run, runbook, ticket, step, sid, scope, to: step.onFail, fault: e?.reask ? faultKey(e.message) : null,
            text: e?.reask ?? `The ${step.id} step failed. Fix the cause in this branch, run only the test files of the files you changed, by path, and commit. Its output:\n${String(e.message ?? e).slice(0, 5000)}` });
          if (r) return r;
        }
        return failStep(db, run, sid, e, rules.classes);
      }
    }
  }
  if (!scope) {
    if (db.meta(`moveto:${run}`)) return applyRepoMove(db, { run, sid: `${runbook.id}/moved`, ticket, to: db.meta(`moveto:${run}`), reason: 'its pull request has merged', adapters });
    const held = await earlierOpen(db, { run, ticket, adapters });
    if (held) {
      db.alarm({ key: `earlier-pr:${ticket.id}`, ticket: ticket.id, text: `${ticket.id} is not done: pull request ${held.n} of ${held.repo}, an earlier repository of this ticket, is still open.` });
      const sid = `${runbook.id}/earlier-pr`;
      db.setStep(run, sid, 'waiting', { until: time(db.now() + 60_000), earlier: held });
      return { state: 'waiting', step: sid };
    }
  }
  return { state: 'done', outputs };
}

// The owner asked for a change of the look: the run goes back to the draw step with his words. Null when that send-back is spent.
function changeBack(db, at, { round, words, picked, q }) {
  const text = `The owner asked for a change. This is your main instruction: ${words}\nContext only, not approval: ${picked ? `the owner picked "${picked}" on` : 'this answers'} "${q.text}". Make the change, then show the new look again (end blocked with new pictures) before anything merges or closes.`;
  return redo(db, { ...at, to: 'draw', text, owner: `look-change:${at.ticket.id}:${round}` });
}

// The design run's ask step ends done only with the owner's yes (src/design-gate.mjs). Null: go on. A change request is sent back
// once, to be shown again; an answer that decides nothing holds the step, and nothing is asked again.
async function unapproved(db, { run, runbook, ticket, step, sid, scope, adapters, out, seal, refuse }) {
  const sealed = seal?.sealed;
  const complete = adapters.agent.complete && ((...x) => adapters.agent.complete(...x));
  const owed = await lookOwed(db, ticket.id, sid, complete);
  if (out) delete out.declined; // the engine's own word, never the agent's
  if (!owed) {
    // With no yes of the owner it asks once more. Still none, the merge is asked at the look.
    if (await designYes(db, run, ticket.id, { seal, out, complete })) return null;
    return refuse(`look-unasked:${run}`, NO_YES) ? { again: true } : null;
  }
  const { round, verdict, words, picked, q } = owed, asked = q.text;
  if (verdict === 'declined') {
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `look-declined:${ticket.id}:${round}`, body: { text: `The answer to question ${round} is "${picked}", so nothing is built or merged after it.` } });
    out.declined = round;
    return null;
  }
  if (verdict === 'none') {
    const text = `Nothing is approved: the answer to question ${round} ("${asked}") decides nothing, so ${ticket.id} stays open and is not asked again. It waits for the owner to write on this ticket in the app (a tracker comment does not wake it): name the look to build, or say what to change.`;
    const key = `look-owed:${ticket.id}:${round}`;
    if (db.addEntry({ ticket: ticket.id, kind: 'note', key, body: { text } })) try { await adapters.tracker?.comment?.(ticket.id, text, key); } catch {}
    db.setStep(run, sid, 'waiting', { unapproved: round, said: wroteOn(db, ticket.id).length, error: text, until: event('look-approval', { recheck: false }) });
    return { state: 'waiting', step: sid };
  }
  const back = changeBack(db, { run, runbook, ticket, step, sid, scope }, owed);
  if (back) return back;
  // The send-back to the draw step is spent (an earlier run used it) and the change is drawn and reviewed: the ask step itself is told, once
  // for each set of sealed pictures, to show it. A step that ends done again after that fails with this cause, and a later redraw gets it again.
  if (sealed?.length) {
    const key = `look-show:${ticket.id}:${createHash('sha256').update([...sealed].sort().join(',')).digest('hex').slice(0, 16)}`;
    const shown = `The owner has not seen the changed look. His words on question ${round} are a change request and no yes: ${words}\nEnd blocked with a look question that shows the pictures the review sealed. Do not end done.`;
    if (refuse(key, shown)) return { again: true };
    return { fail: Object.assign(new Error(`the owner asked for a change on question ${round}, the changed look is drawn and reviewed, the ask step was told to show it (${key}) and ended done again without showing it`), { kind: 'fatal', shape: true }) };
  }
  return { fail: Object.assign(new Error(`the owner asked for a change on question ${round} and the step ended done without showing it again`), { kind: 'fatal', shape: true }) };
}

const NO_YES = 'Nothing is approved: no answer of the owner approves a look of this ticket. Ask which look to take (end blocked with the pictures). Only when the owner\'s own words already pick it, end done and copy those words exactly into design.pick.';

// The question of a push that waits on the owner for a protected path (src/engine.mjs askProtected), as the waiting result of the step.
// Null: nothing waits on him. The lines he refused and the branch still holds end the step; lines he had taken out go back once more.
async function askPush(db, { run, sid, step, ticket, runbook, adapters, rules, hub, proof }) {
  if (!hub?.askProtected || !rules.screen?.protected?.length || !(await adapters.agent.heldPush?.({ run, ticket }))) return null;
  const later = landsLater(runbook, step);
  try { await hub.askProtected({ ticket: ticket.id, branch: later?.branch ?? branchFor(ticket.id, adapters.agent.branchPrefix), base: later?.base, cwd: later?.cwd }); return null; }
  catch (e) {
    noteProof(db, ticket, `${run}:${step.id}`, proof); // his answer goes to this session
    if (!e?.blocked) throw Object.assign(e, e?.faultCause === 'diff-unreadable' ? { kind: 'transient' } : e?.sendBack || kindOf(e) === 'transient' ? {} : { final: true });
    const round = await raise(db, ticket.id, { need: { kind: 'step', step: sid }, ...e.question }, adapters, rules);
    db.setStep(run, sid, 'waiting', { asked: round, push: true, question: e.question.text, error: e.message, until: question(ticket.id, round) });
    return { state: 'waiting', step: sid, asked: round };
  }
}

// The pull request of this run when it is still open: { n, hub }, else null. A read that fails counts as not open.
async function openPull(db, { run, ticket, adapters, scope = '' }) {
  const n = db.pr(run);
  if (scope || !n) return null;
  try {
    const hub = adapters?.githubFor?.(ticket, run) ?? adapters?.github;
    const p = await hub?.pr?.(n);
    return p?.state === 'open' ? { n, hub } : null;
  } catch { return null; }
}

// A pull request of an earlier repository of this ticket that is still open: the ticket is not done while it is.
async function earlierOpen(db, { run, ticket, adapters }) {
  for (const r of db.runsOf(ticket.id)) {
    const n = db.pr(r.id), at = db.meta(`movedfrom:${r.id}`);
    if (!n || !at || r.id === run) continue;
    try {
      const hub = adapters?.githubFor?.({ ...ticket, repo: at }, r.id) ?? adapters?.github;
      if ((await hub?.pr?.(n))?.state === 'open') return { n, repo: at, run: r.id };
    } catch { /* unread: not held */ }
  }
  return null;
}

// A page ticket that reached the default job takes the design job before its first step (src/look-route.mjs): the run is withdrawn
// and starts again there, with no stop and no question.
async function routeLook(db, { run, runbook, ticket, designJob, adapters, rules, policy, layout }) {
  const dflt = adapters.tracker?.defaultJob ?? 'build', sid = `${runbook.id}/route`;
  const cur = db.ticket(ticket.id) ?? ticket;
  if (db.run(run)?.job !== dflt || cur.job !== dflt || designJob === dflt || (!routable(cur) && !designAudit(cur, adapters.tracker?.designSkill))) return null;
  const prior = db.step(run, sid);
  if (prior?.state === 'done' || db.runSteps(run).some(s => s.id !== sid)) return null;
  const complete = adapters.agent?.complete;
  // A design audit by its title needs no model call.
  let got = designAudit(cur, adapters.tracker?.designSkill) ? { look: true, why: 'it is a design audit' } : null;
  try { got ??= await readLook(db, cur, complete && (p => complete.call(adapters.agent, p))); }
  catch (e) {
    if (isLocalFault(e)) throw e;
    if (transientLeft(prior, policy, e)) return holdTransient(db, { run, sid, prior, e, policy });
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `look-route-failed:${run}`, body: { text: `The check for page design work failed, so this ticket runs as a build: ${errorText(e).slice(0, 300)}` } });
  }
  if (!got?.look) {
    if (prior) db.setStep(run, sid, 'done', { skipped: true });
    return null;
  }
  if (layout && jobUntaken(db, layout, cur, designJob)) {
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `look-untaken:${ticket.id}`, body: { text: UNTAKEN(dflt, designJob) } });
    db.setStep(run, sid, 'done', { skipped: true });
    return null;
  }
  db.upsertTicket({ id: ticket.id, source: cur.source, job: designJob }, { by: 'engine' });
  db.addEntry({ ticket: ticket.id, kind: 'note', key: `look-route:${run}`, body: { text: `This ticket runs the ${designJob} job, because ${got.why || 'it changes what a person sees'}. It starts again on that job at once.` } });
  db.setStep(run, sid, 'done', { movedTo: designJob });
  return { state: 'withdrawn', step: sid, moved: designJob, by: 'moved' };
}

// The step a code step's send-back goes to: the one that builds, never a reviewer that ran after it. That is the session the lander
// goes on in; a runbook without one, or a check after the landing, keeps the last agent step before the check.
function builderBefore(runbook, step) {
  const at = runbook.steps.indexOf(step), before = runbook.steps.slice(0, at);
  const lander = landerOf(runbook);
  const session = before.includes(lander) ? null : lander?.session;
  return (before.find(s => s.id === session) ?? before.findLast(s => s.kind === 'agent'))?.id;
}

// The ticket takes the new repository's label (here and in the tracker) and the run is withdrawn: it starts again there.
async function applyRepoMove(db, { run, sid, ticket, to, reason, adapters }) {
  const cur = db.ticket(ticket.id);
  if (cur.source !== 'local') await adapters?.tracker?.setRepo?.(ticket.id, to);
  db.meta(`movedfrom:${run}`, cur.repo ?? ticket.repo ?? '');
  db.upsertTicket({ id: ticket.id, source: cur.source, repo: to }, { by: 'engine' });
  db.addEntry({ ticket: ticket.id, kind: 'note', key: `repo-label:${ticket.id}:${to}`, body: { text: `The ticket now has the repo:${to} label.` } });
  db.addEntry({ ticket: ticket.id, kind: 'note', key: `moved:${run}:${sid}`, body: { text: `Moved from ${ticket.repo ?? 'no repository'} to ${to}${reason ? `: ${String(reason).slice(0, 500)}` : ''}` } });
  db.setStep(run, sid, 'done', { movedTo: to });
  db.meta(`lastmove:${ticket.id}`, JSON.stringify({ from: cur.repo ?? ticket.repo ?? null, to, said: said(db, ticket.id) }));
  return { state: 'withdrawn', step: sid, moved: to, by: 'moved' };
}

// The ticket just moved from `to` into its repository and nothing since came from a person (an answer or a cancel): a move straight
// back would bounce it between two repositories, one stop and one new run each time (OSS-5752: six bounces in 12 minutes).
function bounceOf(db, ticket, to) {
  let last;
  try { last = JSON.parse(db.meta(`lastmove:${ticket.id}`) ?? 'null'); } catch { last = null; }
  if (!last || last.from !== to || last.to !== (db.ticket(ticket.id)?.repo ?? ticket.repo)) return null;
  return said(db, ticket.id) > (last.said ?? 0) ? null : last;
}
// How many answers and person entries the ticket holds: a move is allowed again once one is added after a move.
const said = (db, id) => db.entries(id, 'answer').length + db.entries(id, 'person').length;

// A wait step: done (null), or the run waits, goes back to an agent step or fails (the result).
async function waitStep(db, { run, sid, step, ctx, prior, ticket, runbook, scope, waits, adapters, rules, policy }) {
  const check = waits[step.until] ?? (() => { throw new Error(`no wait check: ${step.until}`); });
  let met;
  try { met = await withDeadline(() => check(ctx), step.timeout ? step.timeout * 1000 : policy.stepTimeout, `wait ${step.until}`); }
  catch (e) {
    // One way out of a wait: any fault in the handling of this one (a GitHub call that throws) ends in a stored next time on this step,
    // the fault's own retryAt when it has one, else the growing wait. The change that woke the wait is never spent with no reaction.
    try { return await reactToWait(e); }
    catch (e2) {
      if (isLocalFault(e2)) throw e2;
      return holdTransient(db, { run, sid, prior, e: e2, policy });
    }
  }
  // What the wait last read (ctx.said: its pull request and what it waits for) stays on the step for the explainer.
  // ctx.soon (ms): the next named deadline of the wait, for an end no event and no change of the pull request says.
  // The check of the merge never waits for time: the merge ends the ticket, and until then only a message about the pull request does.
  if (!met && step.until === 'github.pr.merged' && ctx.until?.kind === 'time') return failStep(db, run, sid, Object.assign(new Error('the check of the merge may not wait for time'), { kind: 'fatal' }), rules.classes);
  if (!met) { db.setStep(run, sid, 'waiting', { ...(check.wake ? { wake: check.wake, ...(ctx.said && { said: ctx.said }) } : {}), until: ctx.until ?? event(check.wake, { at: ctx.soon > 0 ? db.now() + ctx.soon : null }) }); return { state: 'waiting', step: sid }; }
  db.setStep(run, sid, 'done', met); // true, or what the check gave: the address of the merged pull request, or no change
  return null;

  async function reactToWait(e) {
    if (isLocalFault(e)) throw e; // a locked or full database or disk: the job ends, the claim lapses, the run starts again
    // A short fault (network, a 5xx, a GraphQL error, a rate limit) never fails a wait: the step waits and
    // checks again after a backoff that grows with each fault in a row.
    if (kindOf(e) === 'transient') {
      return transientLeft(prior, policy, e) ? holdTransient(db, { run, sid, prior, e, policy }) : failStep(db, run, sid, e, rules.classes);
    }
    // A billing refusal is no fault of the branch: no agent round. One question per repository tells the owner once;
    // its finding entry is the hold.
    if (kindOf(e) === 'billing') {
      if (!billingHold(db, ticket.repo)) {
        // One question for the GitHub owner of the account, whatever repository of it is held: the billing is the account's. A repository
        // of the same owner joins the open question, and its finding names the carrying ticket and round (src/router.mjs billingHold).
        const slug = String(adapters.githubFor?.(ticket)?.slug ?? adapters.github?.slug ?? ''), owner = slug.includes('/') ? slug.split('/')[0] : null;
        const bk = owner ? { kind: 'billing', key: owner } : null, error = String(e.message ?? e);
        const text = 'Is the billing of the code host fixed?', choices = [{ label: 'Billing fixed', description: 'Work starts again there. Until then, none starts.' }];
        const next = () => `${billingKey(ticket.repo)}${db.keyed(billingKey(ticket.repo)).length + 1}`;
        const joined = bk && db.tx(() => {
          const j = openCause(db, ticket.id, bk, { cls: 'money', labels: labelsOf(choices) });
          if (!j) return null;
          db.addEntry({ ticket: ticket.id, kind: 'finding', key: next(), body: { repo: ticket.repo ?? null, round: j.round, on: j, error } });
          joinHold(db, ticket.id, j, `The same billing stopped ${j.ticket}. This ticket waits on question ${j.round} there.`);
          return j;
        });
        if (!joined) {
          const round = await raise(db, ticket.id, { need: { kind: 'billing', repo: ticket.repo ?? null }, quoted: true, text, body: `The code host would not run the checks${ticket.repo ? ` of ${ticket.repo}` : ''} for the account's billing: ${error}. No new work starts there until the billing is fixed. Answer once it is.`, choices, class: 'money', suggestion: 'Fix the billing, then answer Billing fixed', evidence: error, ...(bk ? { cause: bk } : {}) }, adapters, rules);
          db.addEntry({ ticket: ticket.id, kind: 'finding', key: next(), body: { repo: ticket.repo ?? null, round, error } });
        }
      }
      return failStep(db, run, sid, e, rules.classes);
    }
    // The work is not on main yet (src/landing.mjs landingFault): its agent goes on with it at once, in its own session when that session
    // is on this machine. A runbook with no agent to send it to waits for whoever merges it.
    if (e?.landing || e?.sendBack) {
      const to = e.redoTo ?? landerOf(runbook, step)?.id; // `redoTo`: an earlier step the check names (a page changed while it landed)
      if (!to && e.landing) { db.setStep(run, sid, 'waiting', { ...(check.wake ? { wake: check.wake, ...(ctx.said && { said: ctx.said }) } : {}), until: event(check.wake) }); return { state: 'waiting', step: sid }; }
      const r = to && redo(db, { run, runbook, ticket, step, sid, scope, to, text: e.sendBack, head: e.head, owner: e.ownerKey, landing: e.landing ?? null, free: !!e.free, after: !!e.after, rewrites: !!e.rewrites });
      if (r) return r;
    }
    return failStep(db, run, sid, e, rules.classes);
  }
}

// A step that ended with findings and waits for the owner's picks: the answer files them, then the step ends with its own output
// ({ output }); else the result (it waits, goes back or fails).
async function pickAnswer(db, { run, sid, step, prior, ticket, runbook, scope, adapters, rules }) {
  const { round, out: made, finish, repoAsk = null, chosen: chosenBefore = {} } = prior.output.picks;
  const chosen = { ...chosenBefore };
  // An open "file under which repository?" question comes first: its answer names the repository of one pick.
  if (repoAsk) {
    const ra = db.entries(ticket.id, 'answer').find(x => x.round === repoAsk.round);
    if (!ra) return { state: 'waiting', step: sid, asked: repoAsk.round };
    giveInstructions(db, ticket.id, run, sid, [`answer:${ticket.id}:${repoAsk.round}`]);
    const named = (rules.repos ?? []).find(r => [ra.body?.choice, ra.body?.text].some(v => String(v ?? '').trim().toLowerCase() === r.toLowerCase()));
    if (!named) {
      const again = await raise(db, ticket.id, repoQuestion({ ...repoAsk, known: rules.repos ?? [] }, true), adapters, rules);
      db.setStep(run, sid, 'waiting', { picks: { round, out: made, ...(finish ? { finish } : {}), repoAsk: { ...repoAsk, round: again }, chosen }, until: question(ticket.id, again) });
      return { state: 'waiting', step: sid, asked: again };
    }
    chosen[repoAsk.key] = named;
  }
  const a = db.entries(ticket.id, 'answer').find(x => x.round === round);
  if (!a && pickClosed(db, ticket.id, round)) { const o = finish ?? made; db.setStep(run, sid, 'done', o); return { output: o }; }
  if (!a) return { state: 'waiting', step: sid, asked: round };
  const q = db.entries(ticket.id, 'question').find(x => x.round === round)?.body;
  // An answer that names no finding decides nothing (and a round that was not our question has no picks): ask once more.
  const found = q?.picks ?? findingsOf(made);
  if (found.length && (!q?.picks || picksOf(q, a.body ?? {}).unread)) {
    const again = await raise(db, ticket.id, pickQuestion(found, { again: true, repo: ticket.repo }), adapters, rules);
    db.setStep(run, sid, 'waiting', { picks: { round: again, out: made, ...(finish ? { finish } : {}) }, until: question(ticket.id, again) });
    return { state: 'waiting', step: sid, asked: again };
  }
  // The answer is read here, so it is not also handed to a later agent step as an instruction. One that named no finding stays
  // untaken, so its words reach the next agent step.
  giveInstructions(db, ticket.id, run, sid, [`answer:${ticket.id}:${round}`]);
  // "None of these" with words would end the step and lose them: the agent gets them instead (src/questions.mjs, ruling).
  // Words with a pick are a change he asks for (OSS-2309, 2026-12-16: he picked one finding and asked for the choices written
  // again; the pick alone was filed and the ticket closed): the agent gets them and asks again. Only "Something else" takes words as a finding.
  const none = picksOf(q, a.body ?? {}).words;
  if (none) {
    const e = sendBack(new Error('the owner sent the findings back'), ticket.id, round, { choice: a.body?.choice, words: none });
    const back = redo(db, { run, runbook, ticket, step, sid, scope, to: step.id, text: e.sendBack, owner: e.ownerKey });
    if (back) return back;
  }
  let filed;
  try { filed = await filePicks(db, adapters, rules, db.ticket(ticket.id) ?? ticket, round, q, a.body ?? {}, chosen); }
  catch (e) {
    if (isLocalFault(e)) throw e;
    // A finding names a repository the config does not list: the owner chooses one, and nothing is filed or dropped meanwhile.
    if (e?.needRepo) {
      const ask = await raise(db, ticket.id, repoQuestion(e.needRepo), adapters, rules);
      db.setStep(run, sid, 'waiting', { picks: { round, out: made, ...(finish ? { finish } : {}), repoAsk: { key: e.needRepo.key, title: e.needRepo.title, repo: e.needRepo.repo, round: ask }, chosen }, until: question(ticket.id, ask) });
      return { state: 'waiting', step: sid, asked: ask };
    }
    // A stop of the outbound screen on a filed text is the owner's to answer, like any step's: its question opens and this step waits.
    if (e?.blocked && e.question?.text) {
      const stop = await raise(db, ticket.id, { need: { kind: 'ticket' }, ...e.question }, adapters, rules);
      db.setStep(run, sid, 'waiting', { picks: { round, out: made, ...(finish ? { finish } : {}) }, asked: stop, error: String(e.message ?? e), until: question(ticket.id, stop) });
      return { state: 'waiting', step: sid, asked: stop };
    }
    const back = e?.sendBack && redo(db, { run, runbook, ticket, step, sid, scope, to: step.id, text: e.sendBack, owner: e.ownerKey });
    if (back) return back;
    return failStep(db, run, sid, e, rules.classes);
  }
  const out = finish ?? { ...made, picked: filed, noChange: true }; // an audit changes nothing: no push or pull request follows
  db.setStep(run, sid, 'done', out);
  return { output: out };
}

// A blocked agent's question: it is joined to another ticket's, goes back to the agent once for what it lacks (AGAIN), or is
// asked, and the step waits for the answer (the result).
const AGAIN = Object.freeze({ again: true });
// The tag a redo of this run gives its once-only send-back keys (src/end-checks.mjs): each round's send-back is its own.
const redoTagOf = (db, ticket, run) => { const n = redosOf(db, ticket, run); return n ? `:redo${n}` : ''; };

async function askBlocked(db, e, { run, sid, at, step, ticket, adapters, rules, refuse, dirOf, choicesHeld, memo, runbook = null, outputs = {} }) {
  const labelOf = c => String(typeof c === 'string' ? c : c?.label ?? '').trim().toLowerCase();
  // A question for what his last answer on this ticket already granted, with the named thing unchanged, never goes to him again, however
  // its words read: the ticket holds, and one fix is filed for the cause (src/ask-cause.mjs).
  const cause = step.kind === 'agent' ? causeOf(e.question) : null, granted = grantedRound(db, ticket.id, cause);
  const bk = step.kind === 'agent' ? blockedCause(e.question) : null;
  if (granted) {
    const why = `The owner already answered question ${granted} for this cause and it has not changed: ${cause}. Asking again only runs the ticket again.`;
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `holds-cause:${run}:${sid}:${granted}`, body: { text: `Held. ${why} Missing: ${cause}.` } });
    recordFault(db, { code: 'repeat-ask', ticket: ticket.id, run, sid, error: `asked again for ${cause}`, key: `fault:${run}:${sid}:repeat-ask:${granted}` });
    const fix = await fileFix(db, { ticket: ticket.id, run, sid, error: `asked again for ${cause}`, found: { where: 'engine', kind: 'repeat-ask', cause: `${why} Nothing did what his answer asked for. Make the engine do it, or end the run with a reason that names it.` } }, adapters, rules);
    if (fix) return { state: 'withdrawn', step: sid, on: [fix], by: 'fix' };
    const at = db.now() + (rules.policy?.recheck ?? DEFAULT_POLICY.recheck);
    db.setStep(run, sid, 'waiting', { held: cause, error: why, until: time(at) });
    return { state: 'waiting', step: sid, held: cause, retryAt: at };
  }
  // A question with the typed npm fields is read before anything is raised (src/npm-setup.mjs): fields or repository wrong, the setup finished
  // or put off, the registry unread, or another ticket's open card for the same package. Only a card that none of these settles goes on.
  // The whole of it is on unless `cards.npm` is false: then the typed fields are dropped and the question is raised and shown as before.
  if (e.question.npm !== undefined && !(step.kind === 'agent' && rules.cards?.npm !== false)) delete e.question.npm;
  // While the cards are on, a question about npm setup in the agent's own words skips every once-only check, so it goes back once for the typed fields.
  if (step.kind === 'agent' && rules.cards?.npm !== false && untypedNpmSetup(e.question)) {
    const back = NPM_BACK(npmFaults(undefined));
    return refuse(`ask-npm-untyped:${at}`, back) ? AGAIN : failStep(db, run, sid, Object.assign(new Error(`the npm setup question was asked again with no typed fields: ${back.slice(0, 300)}`), { kind: 'fatal', shape: true }), rules.classes);
  }
  // "npm": false is the build's word that this is not an npm setup question: no check, and the field is dropped from the raised copy.
  if (step.kind === 'agent' && e.question.npm !== undefined && e.question.npm !== false) {
    const g = await npmGate(db, ticket, e.question.npm, adapters), pkg = g.fields?.package ?? g.off?.package ?? String(e.question.npm?.package ?? '');
    const sendBack = (key, text, why) => (refuse(`${key}:${at}`, text) ? AGAIN : failStep(db, run, sid, Object.assign(new Error(why), { kind: 'fatal', shape: true }), rules.classes));
    if (g.back) return sendBack('ask-npm', g.back, `the npm setup question was refused: ${g.back.slice(0, 300)}`);
    if (g.go) return sendBack('npm-go', `${g.go}, so no card is raised. Go on with the release. Send the whole RESULT line again.`, `asked for npm setup that is finished: ${g.go}`);
    if (g.off) return sendBack('npm-off', endPutOff(db, ticket.id, pkg), `asked for npm setup that is put off: ${pkg}`);
    if (g.wait) {
      const at2 = db.now() + g.ms;
      db.addEntry({ ticket: ticket.id, kind: 'note', key: `npm-wait:${run}:${sid}:${at2}`, body: { text: `No card is raised yet: ${g.wait}.` } });
      db.setStep(run, sid, 'waiting', { held: 'npm setup', error: g.wait, until: time(at2) });
      return { state: 'waiting', step: sid, held: 'npm setup', retryAt: at2 };
    }
    noteAsked(db, ticket.id, pkg);
    if (g.join) {
      const j = g.join, why = `Another ticket asked for the npm setup of ${pkg}. This ticket waits on question ${j.round} of ${j.ticket} and takes its answer.`;
      db.setStep(run, sid, 'waiting', { joins: j, question: e.question.text, error: String(e.message ?? e), until: question(j.ticket, j.round) });
      db.addEntry({ ticket: ticket.id, kind: 'note', key: `joins:${run}:${sid}:${j.ticket}:${j.round}`, body: { text: why } });
      joinHold(db, ticket.id, j, why);
      return { state: 'waiting', step: sid, joins: j };
    }
    const round = await raise(db, ticket.id, { need: { kind: 'step', step: sid }, ...g.card }, adapters, rules);
    db.setStep(run, sid, 'waiting', { asked: round, question: g.card.text, until: question(ticket.id, round) });
    return { state: 'waiting', step: sid, asked: round };
  }
  // A question about a thing the owner already put off with Not now raises nothing, however its words read: the build is told to take its way for "no" (src/not-now.mjs).
  const offKey = step.kind === 'agent' ? notNowKey(e.question, ticket.repo) : null;
  if (offKey && notNowOff(db, offKey)) {
    const text = `${endNotNow(db, ticket.id, offKey)} Send the whole RESULT line again.`;
    return refuse(`not-now:${at}`, text) ? AGAIN : failStep(db, run, sid, Object.assign(new Error(`asked about something the owner put off with Not now: ${offKey}`), { kind: 'fatal', shape: true }), rules.classes);
  }
  const { files = [], attachments: kept = [], lost = [], withdrawn, page: pageAsked = null, ...q } = e.question;
  delete q.npm;
  const first = step.kind === 'agent' ? choicesHeld() : null;
  if (first && q.choices?.length && q.choices.every(c => first.some(h => labelOf(h) === labelOf(c)))) q.choices = memo.choices = keepHeld(first, q.choices, withdrawnOf({ withdrawn })).list;
  // A report is kept with its title. One that is named and cannot be kept goes back to the agent: a question without it is no review.
  const read = files.map(f => (isDocument(f) ? keepDocument(db, dirname(f), basename(f)) ?? { lost: basename(f) } : { hash: db.putBlob(readFileSync(f), typeOf(f)), name: basename(f), type: typeOf(f) }));
  const missing = [...lost, ...read.filter(a => a.lost).map(a => a.lost)];
  if (missing.length && step.kind === 'agent') {
    if (refuse(`ask-report:${at}`, `${lostDocument(missing)} Your question was: ${q.text.slice(0, 1500)}`)) return AGAIN;
    return failStep(db, run, sid, Object.assign(new Error(`the blocked agent's report is not there: ${missing.join(', ')}`), { kind: 'fatal', shape: true }), rules.classes);
  }
  // A page is kept with every local file it uses, before the folder goes. One that cannot be kept goes back to the agent once, with the names.
  let kept_page = null;
  if (pageAsked?.path && step.kind === 'agent') {
    const got = keepPage(db, await dirOf() ?? process.cwd(), pageAsked, { limit: rules.pageBytes ?? PAGE_BYTES });
    if (got.faults) {
      if (refuse(`ask-page:${at}`, `${PAGE_BACK(got.faults, rules.pageBytes ?? PAGE_BYTES)} Your question was: ${q.text.slice(0, 1500)}`)) return AGAIN;
      return failStep(db, run, sid, Object.assign(new Error(`the blocked agent's page cannot be kept: ${JSON.stringify(got.faults).slice(0, 400)}`), { kind: 'fatal', shape: true }), rules.classes);
    }
    kept_page = got.page;
  }
  // A preview comes from the repository's own settings. A repository with none says so here, so the agent gives a page instead.
  const noPreview = q.preview && step.kind === 'agent' ? previewLack(rules.repoInfo, ticket.repo) : null;
  if (noPreview) {
    if (refuse(`ask-preview:${at}`, `${noPreview} Your question was: ${q.text.slice(0, 1500)}`)) return AGAIN;
    delete q.preview;
  }
  const attached = [...kept, ...read.filter(a => !a.lost)];
  // A choice names its picture: an attached file by its name (the page draws it), or a file of the worktree, which is kept.
  // A choice may carry several labeled screens in `images`, each drawn the same way, in order.
  const dir = (q.choices ?? []).some(c => c?.image || c?.images?.length) ? await dirOf() : null;
  const given = q.choices ?? [];
  // No picture of code reaches the owner (src/pictures.mjs, dropCode): it leaves the choice and the attached files.
  const typed = given.map(c => (typeof c === 'string' ? { label: c } : c));
  const doubt = step.kind === 'agent' ? doubtful(typed) : [], clean = dropCode(typed);
  const gone = new Set(clean.dropped.map(d => basename(String(d))));
  const names = attached.map(a => a.name);
  const shown = clean.list.map(c => pictured(db, dir, c, names));
  // A plain word stays a plain word: the choice rules let a "Yes" / "No" pair go without descriptions.
  q.choices = shown.map((c, i) => (typeof given[i] === 'string' ? given[i] : { label: c.label, ...(c.description ? { description: c.description } : {}), ...(c.undoable === true ? { undoable: true } : {}), ...(c.needsOwner === true ? { needsOwner: true } : {}), ...(c.image ? { image: c.image } : {}), ...(c.images ? { images: c.images } : {}) }));
  const attachments = [...new Map([...attached.filter(a => !gone.has(a.name)), ...shown.flatMap(c => [c.picture, ...(c.pictures ?? [])]).filter(Boolean)].map(a => [`${a.hash}:${a.name}`, a])).values()];
  // A question of class other whose only call is a run again, or a step on the engine machine, is never posted: it ends as a failed
  // step, which the retry rule runs again and records as a stepfail entry (src/step-fails.mjs, src/choice-rules.mjs machineStepAsk).
  if (step.kind === 'agent' && classOf(q.class, rules.classes) === 'other' && !q.picks && !q.screen && !q.approval && !q.cap && !q.watch && !engineActs(q).length && machineStepAsk(q)) {
    const reason = String(q.text).slice(0, 1500);
    return failStep(db, run, sid, Object.assign(new Error(`the blocked agent asked the owner for a run again or a step on the engine machine: ${reason}`), { kind: 'fatal', shape: true, failed: { reason, tried: 'nothing more on this machine', suggestion: String(q.suggestion ?? '').slice(0, 500) } }), rules.classes);
  }
  // A question needs a recommendation and its evidence (ask refuses a bare one). A blocked agent without them gets
  // one retry that says what is missing; a second bare question fails the step with that reason.
  // A look question of a design run is the owner's yes to pictures the engine holds: when the agent left out its recommendation or
  // its evidence, the engine fills them from the question's own choices and pictures, so the step does not fail on a bare ask.
  if (step.kind === 'agent' && isDesign(runbook) && aboutLook({ ...q, choices: shown })) {
    const pics = attachments.map(a => a.name).filter(Boolean);
    if (!q.suggestion) q.suggestion = labelOf(shown[0] ?? '') || 'Approve this look';
    if (!(Array.isArray(q.evidence) ? q.evidence.length : q.evidence)) q.evidence = pics.length ? pics.slice(0, 6) : ['the look drawn for this ticket'];
  }
  const lacks = [!q.suggestion && 'a recommendation', !(Array.isArray(q.evidence) ? q.evidence.length : q.evidence) && 'its evidence'].filter(Boolean).join(' and ');
  if (lacks) {
    if (refuse(`ask-lacks:${at}`, `Your question (${q.text.slice(0, 1500)}) left out ${lacks}. Ask it again with a suggestion (what you recommend) and its evidence.`)) return AGAIN;
    return failStep(db, run, sid, Object.assign(new Error(`the blocked agent asked without ${lacks}: ${q.text.slice(0, 1500)}`), { kind: 'fatal', shape: true }), rules.classes);
  }
  // A file of the run named as evidence is read: a receipt of a job that did not run is no evidence, and the question goes back.
  const noRun = step.kind === 'agent' ? failedReceipts(await dirOf(), q.evidence) : [];
  if (noRun.length) {
    if (refuse(`ask-receipt:${at}`, RECEIPT_BACK(noRun, q.text.slice(0, 1500)))) return AGAIN;
    return failStep(db, run, sid, Object.assign(new Error(`the blocked agent named a receipt of a job that did not run as evidence: ${noRun.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
  }
  // A question outside his classes with no choices gives the engine nothing to take: it goes back once, to take its own
  // suggestion or to give choices with each one marked. Asked so again, the suggestion is taken only when the run marked it
  // undoable and needing nothing from him (src/questions.mjs settleChoice); else he is asked.
  if (step.kind === 'agent' && classOf(q.class, rules.classes) === 'other' && !(q.choices ?? []).length && !(q.commands ?? []).length && !documentsOf({ attachments }).length
    && refuse(`ask-other-bare:${at}`, `${OTHER_BARE} Your question was: ${q.text.slice(0, 1500)} Your suggestion was: ${String(q.suggestion).slice(0, 500)}`)) return AGAIN;
  // The owner is never asked what no answer can change, nor the same thing twice (src/choice-rules.mjs): the question is not
  // shown, and the agent gets it back with what he already said.
  const settled = step.kind === 'agent' ? settledFaults(q, answeredAsks(db, ticket.id)) : [];
  const had = step.kind === 'agent' && asksWhichFixes(q) ? pickedBefore(db, ticket.id, { own: true }) : null;
  if (had) settled.push(`the owner already picked on ${had.ticket}: ${had.said}`);
  if (settled.length) {
    if (refuse(`ask-settled:${at}:${db.entries(ticket.id, 'question').length}`, askSettled(q.text, settled))) return AGAIN;
    return failStep(db, run, sid, Object.assign(new Error(`the blocked agent asked again what is settled: ${settled.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
  }
  // A question to skip a commit or push check, a hook or a key scan is never decided by the engine: the run gets it back once.
  if (step.kind === 'agent' && skipsCheck(q) && refuse(`ask-skip-check:${at}`, `${SKIP_BACK} Your question was: ${q.text.slice(0, 1500)}`)) return AGAIN;
  // A choice that has the engine act on the branch gets the question back once, and the step runs here from then on: the
  // rewrite it asks for is the build's own work, and only this machine lets its push land (src/choice-rules.mjs engineAct).
  const acts = step.kind === 'agent' ? engineActs(q) : [];
  if (acts.length && refuse(`ask-engine-act:${at}`, askEngineAct(q.text, acts), { rewrites: true })) { leavePlace(db, run, REWRITE_WHY); return AGAIN; }
  // A choice that names an action (set up, attach, start, turn on) names what does it, or the question is not shown (src/ask-cause.mjs).
  const idle = step.kind === 'agent' ? unperformed(q) : [];
  if (idle.length) {
    if (refuse(`ask-unperformed:${at}:${db.entries(ticket.id, 'question').length}`, askUnperformed(q.text, idle))) return AGAIN;
    return failStep(db, run, sid, Object.assign(new Error(`the blocked agent offered a choice that names an action nothing performs: ${idle.join(', ')}`), { kind: 'fatal', shape: true }), rules.classes);
  }
  // One choice for each thing, each with its impact (src/choice-rules.mjs): an agent that bundles them is asked once more.
  const faults = step.kind === 'agent' ? choiceFaults({ ...q, report: documentsOf({ attachments }).length > 0 }, { strict: true }) : [];
  if (faults.length) {
    if (refuse(`ask-choices:${at}:${db.entries(ticket.id, 'question').length}`, askAgain(q.text, faults))) return AGAIN;
    return failStep(db, run, sid, Object.assign(new Error(`the blocked agent's question was refused twice: ${faults.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
  }
  // A report with no ways to apply it goes back once; after that the question is asked as it is, report and all.
  const unapplied = step.kind === 'agent' ? reportFaults(q, documentsOf({ attachments }).length) : [];
  if (unapplied.length && refuse(`ask-apply:${at}`, askAgain(q.text, unapplied))) return AGAIN;
  // Pictures go back once for each question, whatever is wrong with them: pairs attached with no choice for each (the guess
  // reads file names), or a pick of several seen things with a picture missing. Then the question is asked as it is.
  // A very wide picture on a choice is several screens stitched into one strip: it goes back once, to be split.
  const refs = new Set(shown.flatMap(c => [c.image, ...(c.images ?? []).map(x => x.image)]));
  const strips = step.kind === 'agent' ? attachments.filter(a => (refs.has(a.hash) || refs.has(a.name)) && stitched(db.blob(a.hash)?.data)) : [];
  const wide = [...new Set(strips.map(a => a.name))];
  const inStrip = c => [c.image, ...(c.images ?? []).map(x => x.image)].some(r => strips.some(a => a.hash === r || a.name === r));
  if (wide.length && refuse(`ask-split:${at}`, `${ASK_SPLIT(wide)} Your question was: ${q.text.slice(0, 1500)} Your choices were: ${backList(given, given.filter((_, i) => inStrip(shown[i])), CHOICES)}`, { note: JSON.stringify({ choices: given }) })) return AGAIN;
  // A look question (one pick among designs, not a list of things to tick) whose option pictures the owner cannot tell apart, or
  // whose before and after does not say which side is which, never reaches him: it goes back to the agent with the measure and
  // the crop, twice; a third such question goes back once more to ask with the build's own first choice as one before and
  // after, and what comes back is asked as it is: never a Try again or Drop it (src/pictures.mjs, lookFaults).
  const fileOf = ref => attachments.find(a => a.hash === ref || a.name === ref);
  const byHash = shown.map(c => ({ ...c, ...(c.image ? { image: fileOf(c.image)?.hash ?? c.image } : {}), ...(c.images ? { images: c.images.map(x => ({ ...x, image: fileOf(x.image)?.hash ?? x.image })) } : {}) }));
  const look = step.kind === 'agent' && !q.multi ? lookFaults(byHash, ref => db.blob(ref)?.data ?? null, ref => fileOf(ref)?.name ?? '') : [];
  if (look.length) {
    const sent = db.entries(ticket.id, 'instruction').filter(x => x.key?.startsWith(`ask-alike:${at}:`)).length;
    const tail = ` Your question was: ${q.text.slice(0, 1500)} Your choices were: ${backList(given, given, CHOICES)}`;
    if (sent < 2 && refuse(`ask-alike:${at}:${sent}`, `${ASK_ALIKE(look)}${tail}`)) return AGAIN;
    if (refuse(`ask-alike-one:${at}`, `${ASK_ALIKE_ONE(look)}${tail}`)) return AGAIN;
  }
  // A question about a page's look gives a list of changes, each with its own before and after pair (src/page-changes.mjs). Switched
  // off (`cards.reviews`), the list is dropped and no question is refused for it.
  const changePics = [];
  if (q.changes && !(step.kind === 'agent' && rules.cards?.reviews === true)) delete q.changes;
  else if (q.changes) {
    const [cdir, taken] = [await dirOf(), new Map()];
    const one = ref => {
      if (typeof ref !== 'string') return undefined;
      if (!taken.has(ref)) { const got = pictured(db, cdir, { image: ref }, names); if (got.picture) changePics.push(got.picture); taken.set(ref, got.image); }
      return taken.get(ref);
    };
    const resolved = q.changes.filter(c => c && typeof c === 'object').map(c => ({ ...c, pairs: pairsOf(c).map(p => ({ ...p, before: one(p.before), after: one(p.after) })) }));
    const bad = changeFaults(resolved, ref => db.blob(ref)?.data ?? null);
    if (bad.length) {
      const sent = db.entries(ticket.id, 'instruction').filter(x => x.key?.startsWith(`ask-changes:${at}:`)).length;
      if (sent < 2 && refuse(`ask-changes:${at}:${sent}`, ASK_CHANGES(bad, q.text))) return AGAIN;
      return failStep(db, run, sid, Object.assign(new Error(`the page changes were refused twice: ${bad.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
    }
    q.changes = keptChanges(resolved, ref => ref);
  }
  // A design run puts a look to the owner only after its method ran: the brief, the reference board and a passed review of exactly
  // these pictures (src/design-gate.mjs). The engine holds the gate; the refusal names what is missing. A picture changed after
  // the review has another hash, so the question is refused until a new review. The ask goes back twice; then the step fails.
  if (step.kind === 'agent' && isDesign(runbook) && designPath(outputs) !== 'audit' && aboutLook({ ...q, choices: shown })) {
    const names = new Map(attachments.map(a => [a.hash, a.name]));
    const missing = designFaults(outputs, hashesOf(byHash), names);
    if (missing.length) {
      // The brief and the board are the brief step's output; the ask step cannot write them. A lack there sends the run back to the
      // brief step (bounded by its redos), never only to the ask agent, which could not mend it (a look question stopped five tries).
      const back = runbook.steps.some(s => s.id === 'brief') && [...briefFaults(outputs), ...boardFaults(outputs)].length > 0 && step.id !== 'brief'
        ? redo(db, { run, runbook, ticket, step, sid, scope: sid.slice(0, sid.length - `${runbook.id}/${step.id}`.length), to: 'brief', fault: 'design-brief',
          text: `The engine cannot show the owner a look: ${missing.join('; ')}. Write the design brief again: end with "design":{"brief":{"rules":[...],"approved":[...],"platform":"..."},"board":[{"source":"<web address or file>","note":"<what it teaches>"}]} in the RESULT line.` })
        : null;
      if (back) return back;
      const sent = db.entries(ticket.id, 'instruction').filter(x => x.key?.startsWith(`ask-design:${at}:`)).length;
      if (sent < 2 && refuse(`ask-design:${at}:${sent}`, step.id === 'ask' ? ASK_DESIGN(missing, q.text) : ASK_EARLY(q.text))) return AGAIN;
      return failStep(db, run, sid, Object.assign(new Error(`the design question was refused: ${missing.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
    }
    q.body = [q.body, stepsLine(outputs, runbook)].filter(Boolean).join('\n');
  }
  // A board that requires a design method (config designMethod) shows no look until each required step reports a file that exists and
  // is not empty (src/design-method.mjs). The refusal names the step and writes nothing; a look let through is recorded just before it.
  const method = step.kind === 'agent' && !(isDesign(runbook) && designPath(outputs) === 'audit') ? methodOf(rules) : null;
  if (method && aboutLook({ ...q, choices: shown }) && (shown.some(c => c.image || c.images?.length) || attachments.some(a => String(a.type).startsWith('image/')) || kept_page || pageAsked || q.preview)) {
    const dir = await dirOf(), work = { kind: workKind(method, { text: `${ticket.title ?? ''}\n${ticket.body ?? ''}` }), path: pathOf() };
    const missing = methodFaults(method, outputs, work, filesCheck(dir));
    if (missing.length) {
      const sent = db.entries(ticket.id, 'instruction').filter(x => x.key?.startsWith(`ask-method:${at}:`)).length;
      if (sent < 2 && refuse(`ask-method:${at}:${sent}`, ASK_METHOD(missing, q.text))) return AGAIN;
      return failStep(db, run, sid, Object.assign(new Error(`the look was refused: ${missing.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
    }
    db.addEntry({ ticket: ticket.id, kind: 'design-run', key: `design-run:${ticket.id}:${db.entries(ticket.id, 'question').length + 1}`, body: runBody(method, outputs, work, rules.machine) });
  }
  const loose = step.kind === 'agent' ? pairFaults(q, attachments.map(a => a.name)) : [];
  const bare = q.multi ? unpictured(shown.filter(isThing)) : [];
  // A pick among looks (class brand) whose choices carry no picture of their own goes back once, naming them.
  const noLook = step.kind === 'agent' && !q.multi && classOf(q.class, rules.classes) === 'brand' && shown.length >= 3 ? shown.filter(c => !c.image && !c.images?.length) : [];
  // A question about a page or a site names a page or a preview the owner can open: it goes back with the pictures check, once.
  const aboutPage = step.kind === 'agent' ? pageLack({ ...q, page: kept_page ?? pageAsked }, { html: (await changedHtml(await dirOf(), (cwd, a) => outboundRun({ call: 'page-question', target: 'git diff' }, 'git', a, { cwd, timeout: 20_000 }))).length > 0 }) : [];
  if (loose.length || bare.length || doubt.length || aboutPage.length || noLook.length > 1) {
    const text = [aboutPage.length && PAGE_ASK(aboutPage, q.text), loose.length && askAgain(q.text, loose), doubt.length && `${ASK_SHOWS(doubt.map(c => c.label))} Your question was: ${q.text.slice(0, 1500)}`, noLook.length > 1 && `${noLook.length} choices to pick a look from have no picture of their own: ${noLook.map(c => c.label).join('; ').slice(0, 1500)}. Give each choice its picture, with "image":"<path>" or "images":[{"label":"<screen>","image":"<path>"}] on the choice, and ask again (status blocked). Your question was: ${q.text.slice(0, 1500)} Your choices were: ${backList(given, given, CHOICES)}`, bare.length && `${ASK_AGAIN(bare.map(c => c.label))} Ask your question again (status blocked), with the same choices, each with its description, and "multi": true. Your question was: ${q.text.slice(0, 1500)} Your choices were: ${backList(shown, bare, { ...CHOICES, show: ({ label, description }) => ({ label, description }) })}`].filter(Boolean).join(' ');
    if (refuse(`ask-pictures:${at}:${db.entries(ticket.id, 'question').length}`, text, { note: JSON.stringify({ choices: given }) })) return AGAIN;
  }
  // A question is a short whole title and a plain short body: one that is not goes back once; then a long title is split.
  const long = step.kind === 'agent' ? [...titleFaults(q.text), ...askFaults(q)] : [];
  if (long.length && refuse(`ask-title:${at}${redoTagOf(db, ticket.id, run)}`, `${ASK_TITLE(long)} Your question was: ${q.text.slice(0, 1500)}`)) return AGAIN;
  // Another ticket's open question with this cause, class and choices: this ticket waits on it and takes its answer. The look and the
  // ask run in one tick with no wait between them, so runs that stop at once make one question (src/cause.mjs).
  const joins = bk && db.tx(() => {
    const j = openCause(db, ticket.id, bk, { cls: classOf(q.class, rules.classes), labels: labelsOf(q.choices) });
    if (!j) return null;
    const why = `The same ${bk.kind === 'browser' ? 'missing browser' : bk.kind} stopped ${j.ticket} (${bk.key}). This ticket waits on question ${j.round} there and takes its answer.`;
    db.setStep(run, sid, 'waiting', { joins: j, question: e.question.text, error: String(e.message ?? e), until: question(j.ticket, j.round) });
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `joins:${run}:${sid}:${j.ticket}:${j.round}`, body: { text: why } });
    joinHold(db, ticket.id, j, why);
    return j;
  });
  if (joins) return { state: 'waiting', step: sid, joins };
  const round = await raise(db, ticket.id, { need: { kind: 'step', step: sid }, ...(step.kind === 'agent' ? titled(q) : q), attachments: [...attachments, ...changePics.filter(a => !attachments.some(x => x.hash === a.hash && x.name === a.name))], ...(kept_page ? { page: kept_page } : {}), ...(bk ? { cause: bk } : {}) }, adapters, rules);
  if (cause) db.kv(causeKey(ticket.id, round), cause);
  db.setStep(run, sid, 'waiting', { asked: round, question: e.question.text, error: String(e.message ?? e), ...(bk?.kind === 'browser' ? { browser: bk.key } : {}), until: question(ticket.id, round) });
  return { state: 'waiting', step: sid, asked: round };
}

// The agent session of a step's last answer in this run, as an instruction's `session` field: the send-back resumes it.

function sessionOf(db, ticket, run, step) {
  const session = db.entries(ticket, 'proof').findLast(x => x.key.startsWith(`proof:${run}:${step}:`))?.body?.sessionId;
  return typeof session === 'string' && session ? { session } : {};
}
// The same for the step a send-back goes to: one that goes on in an earlier step's session (`session`) and has none yet takes that one.
const sessionTo = (db, ticket, run, runbook, to) => {
  const own = sessionOf(db, ticket, run, to), from = runbook.steps.find(s => s.id === to)?.session;
  return own.session || !from ? own : sessionOf(db, ticket, run, from);
};


// An outage (the network or the service is down) and a rate limit or a reset time the error names are no count: the step
// keeps waiting, with the capped back-off, until it ends.
const charged = e => !(isServerFault(e) || isRateFault(e) || e?.rateLimited || e?.retryAt || e?.limiterDown);

function transientLeft(prior, policy = {}, e) {
  return !charged(e) || (prior?.state === 'waiting' ? prior.output?.tries ?? 0 : 0) < (policy.transientTries ?? DEFAULT_POLICY.transientTries) - 1;
}

// The step waits out a short fault: the controller resumes the run once retryAt has passed. `faults` grows the back-off
// with every fault in a row; `tries` counts only the faults that are no outage. A try that ends in "the other machine lacks" is no fault of the step.
export function holdTransient(db, { run, sid, prior, e, policy = {} }) {
  const was = prior?.state === 'waiting' ? prior.output ?? {} : {};
  const faults = (was.faults ?? was.tries ?? 0) + (e?.lacks ? 0 : 1), tries = (was.tries ?? 0) + (charged(e) ? 1 : 0);
  const retryAt = heldAt(e, `${run}:${sid}`) ?? db.now() + backoff(faults, policy.stepBackoff, policy.stepBackoffMax);
  if (e?.browserDown) fault(db, 'browser', e); // the signed-in browser did not start: an alarm and a retry, never a question to the owner
  db.setStep(run, sid, 'waiting', { retryAt, tries, faults, kind: 'transient', error: String(e?.message ?? e), ...(e?.claudeAuth && { auth: true }), ...(e?.claudeCredit && { credit: true }), ...(e?.remote && { remote: true }), ...(e?.remoteDown && { launch: true }), ...(isTrackerLimit(e) && { tracker: true }), ...(isAgentTimeout(e) && { agentTimeout: true }), until: time(retryAt) });
  return { state: 'waiting', step: sid, retryAt, kind: 'transient' };
}

function failStep(db, run, sid, e, classes) {
  const error = errorText(e), kind = kindOf(e), cls = classOf(e?.class, classes), failed = e?.failed;
  const cause = e?.faultCause ?? null, shape = !!(e?.shape || e?.reask); // an answer of the wrong shape sent back already: its repeat asks on this ticket alone
  const named = Number.isFinite(e?.retryAt) && e.retryAt > db.now() ? e.retryAt : null; // the next-try time the fault names: a retry waits for it
  db.setStep(run, sid, 'failed', { error, kind, class: cls, ...(failed ? { failed } : {}), ...(shape ? { shape } : {}), ...(cause ? { cause } : {}) });
  // The record of the cause, from the same diagnosis the failure path reads next (src/diagnose.mjs); a record that cannot be written
  // never stops the failure: one alarm says so (src/fault-record.mjs).
  let ticket = null, found = null;
  try { ticket = db.run(run)?.ticket; found = diagnose(db, { ticket, run, sid, error, kind, class: cls, failed, shape, cause }); } catch { /* recorded as unknown */ }
  recordFailedStep(db, { ticket, run, sid, e, found });
  return { state: 'failed', step: sid, error, kind, class: cls, ...(failed ? { failed } : {}), ...(shape ? { shape } : {}), ...(cause ? { cause } : {}), ...(named ? { retryAt: named } : {}) };
}

// Send a run back to an earlier step with an instruction for its agent; the steps from there on run again in the same worktree.
// maxRedo (default 2) bounds the redos each step asks for in a run; null once it is used up. owner: the key of an answer of the
// owner that sends the work back; each answer does so once and is not counted, since only a new answer makes another.
// fault: the kind of a shape fault a code step sends back for (faultKey). Each kind has its own maxRedo, so a review that fixed one
// fault is sent back once more for a different one, not held for the owner (OSS-2423, 2026-12-12); all kinds together stop at three times
// maxRedo. A redo with no fault counts toward every kind.
// landing: what the check of the landing found (src/landing.mjs); free: its checks only still run.
// rewrites: the instruction makes the build rewrite its branch (one commit on top of main, an amend or squash of
// a commit the outbound screen refused: src/questions.mjs cleared), which needs a force
// push. A run placed on the other machine or a Railway cell fails on that place (adapters/agent/cells.mjs leavePlace): the job service there refuses
// every force push, so the step could never end there (live, 2026-12-22: four tries of one build, each a whole job lost). The
// instruction keeps the mark, so a new run that takes it is placed here too (src/place.mjs rewriteDue).
function redo(db, { run, runbook, ticket, step, sid, scope = '', to, text, head, owner, fault = null, landing = null, free = false, after = false, rewrites = false }) {
  const target = runbook.steps.findIndex(s => s.id === to);
  const made = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`));
  const redos = made.length;
  // The count starts again after the owner's last "Try again" (a key with :retry:), which is no redo of its own. The rounds of the landing
  // are counted by themselves, so what a run spent under an older runbook never holds it back; a round for checks that only still run
  // is not counted.
  const since = made.slice(made.findLastIndex(x => x.key.includes(':retry:')) + 1).filter(x => (landing ? x.body?.landing && !x.body.free && !!x.body.after === after : !x.body?.landing && !x.body?.conflict));
  const max = after ? AFTER_ROUNDS : step.maxRedo ?? 2, same = fault ? since.filter(x => (x.body?.fault ?? null) === null || x.body.fault === fault).length : since.length;
  if (target < 0 || (owner ? db.entrySeq(owner) : !free && (same >= max || since.length >= max * 3))) return null;
  // The instruction and every step reset are one transaction: a cut part-way (a lost claim, SQLITE_BUSY, a crash)
  // leaves no redo at all, never a reset agent step with the push and pull request steps still done.
  db.tx(() => {
    db.addEntry({ ticket: ticket.id, kind: 'instruction', key: owner ?? `redo:${run}:${sid}:${redos + 1}`, body: { text, ...(head ? { head } : {}), ...(landing ? { landing } : {}), ...(after ? { after } : {}), ...(free ? { free } : {}), ...(rewrites ? { rewrites } : {}), ...(fault ? { fault } : {}), ...(fault || landing ? sessionTo(db, ticket.id, run, runbook, to) : {}) } });
    for (const s of runbook.steps.slice(target)) db.setStep(run, `${scope}${runbook.id}/${s.id}`, 'redo');
    if (rewrites) leavePlace(db, run, REWRITE_WHY);
  });
  return { state: 'waiting', step: sid, redo: to };
}

// The engine acts on a diagnosed cause: it files a fix ticket that the ticket waits on.
// Null when it cannot act (an owner's cause, no tracker or no outcome to file in): the caller asks him.
async function actOn(db, { ticket, run, sid, error, found, failed }, adapters, rules) {
  if (found.where === 'owner') return null;
  if (found.where === 'verdict') return holdFailure(db, { ticket, run, sid, error, failed }, found.cause, db, adapters);
  if (found.where === 'archived') return holdArchived(db, { ticket, run, sid, error });
  const fix = await fileFix(db, { ticket, run, sid, error, found, failed }, adapters, rules);
  return fix ? { state: 'withdrawn', step: sid, on: [fix], by: 'fix' } : null;
}

// A failure of no owner class and no cause found (diagnose gives null) runs its step again unknownTries times (limits.unknownTries; 0 is no
// retry), each after a longer wait, with no question (owner, 2026-12-21: 64 such questions in 14 days, never one Drop it). The agent's own
// "failed" counts the same way. The tries are counted for the ticket and the step since the step last passed (src/step-fails.mjs), so a
// new run does not count them again. Before each retry the step gets one instruction: the try, the last reason, what was tried, what the
// agent suggested. After the last, it is an engine cause: { found } goes to actOn, which files one fix (fileFix) or, with nowhere to file or
// a fix already filed for this step, holds the step and asks nothing. Still asked at once: a failure in an owner class and an outbound
// screen stop the owner answered Stop (those are not retried). Returns { res } for a retry.
function unknownFault(db, { ticket, run, sid, error, failed, shape, class: cls, retryAt: named }, policy) {
  // A stop fault (a refusal or a repository that is not there) cannot succeed on a retry: no timed retry, it goes on to its fix or its question.
  if (shape || ownerClass(cls) || OWNER_STOP.test(String(error ?? '')) || isStopFault(new Error(String(error ?? '')))) return null;
  // The agent's own verdict that the work cannot be done as written: no retry and no unblock ticket; the reason goes on the ticket itself.
  if (isVerdict(failed)) {
    const cause = `The agent ended the step as failed and says the work cannot be done as written. Reason: ${String(failed.reason ?? error ?? '').slice(0, 300)}`;
    db.addEntry({ ticket, kind: 'note', key: `verdict:${run}:${sid}`, body: { text: `${cause}. What it tried: ${String(failed.tried ?? 'it did not say').slice(0, 500)}. What it suggested: ${String(failed.suggestion ?? 'nothing').slice(0, 500)}. No ticket was filed to unblock it.` } });
    return { found: { where: 'verdict', kind: 'verdict', cause } };
  }
  const n = handledSince(db, ticket, sid, 'retry').length, max = policy.unknownTries ?? DEFAULT_POLICY.unknownTries;
  if (n >= max) {
    return failed
      ? { found: { where: 'engine', kind: 'unfinished', cause: `The agent ended the step as failed ${n + 1} times. It ran again ${n} times with what it tried, and could not finish. Reason: ${String(failed.reason ?? error ?? '').slice(0, 300)}` } }
      : { found: { where: 'engine', kind: 'unknown', cause: `The step broke ${n + 1} times and its run record shows no cause. Last error: ${String(error ?? '').replace(/\s+/g, ' ').trim().slice(0, 150) || 'none'}. It ran again ${n} times, each after a longer wait, and broke the same way` } };
  }
  const retryAt = Math.max(db.now() + backoff(n + 1, policy.stepBackoff, policy.stepBackoffMax), Number.isFinite(named) ? named : 0); // never before the time the fault names
  db.tx(() => {
    recordHandled(db, { ticket, sid }, 'retry', { run, n: n + 1, retryAt });
    db.addEntry({ ticket, kind: 'finding', key: `unknown:${run}:${sid}:${n + 1}`, body: { run, step: sid, error: String(error ?? '').slice(0, 2000), retryAt } });
    db.addEntry({ ticket, kind: 'instruction', key: `retry:${run}:${sid}:auto${n + 1}`, body: { text: retryText({ n: n + 1, max, error, failed }) } });
    db.setStep(run, sid, 'waiting', { retryAt, kind: 'retry', retry: n + 1, error: String(error ?? ''), until: time(retryAt) });
  });
  return { res: { state: 'waiting', step: sid, retryAt, kind: 'retry' } };
}

// The recent merges on the paths a run's ticket names, read once for the run and kept for its later agent starts, in every process:
// only the matches the prompt takes. Read again when the ticket names other paths. A failed read gives none and is not kept.
const MERGES = 'merges:';
async function mergesOnce(db, run, hub, paths) {
  if (!hub?.recentMerges) return [];
  const asked = JSON.stringify([hub.slug ?? null, paths]);
  const had = JSON.parse(db.meta(`${MERGES}${run}`) ?? 'null');
  const withFrom = (list, from) => { if (from) list.from = from; return list; };
  if (had?.asked === asked) return withFrom(had.list, had.from);
  try {
    const list = await hub.recentMerges(paths) ?? [];
    db.meta(`${MERGES}${run}`, JSON.stringify({ asked, list, from: list.from ?? null }));
    return list;
  } catch { return []; }
}

// Whether nobody can push to the base (adapters/github.mjs pullRequestsOnly). An agent start never waits long for GitHub: a read that
// fails or takes longer than this says no, so the direct push check stays; a late answer is still kept for the next start.
const CLOSED_BASE_MS = 3_000;
async function closedBase(hub) {
  const late = sleep(CLOSED_BASE_MS);
  try { return await Promise.race([Promise.resolve(hub?.pullRequestsOnly?.()), late]) === true; }
  catch { return false; }
  finally { late.stop(); }
}

// Whether a step's result names work it finished: a Done-when item met, or an audit's or a plan's own output.
const gaveWork = o => !!(o?.met?.length || o?.findings?.length || o?.parts?.length || o?.filing);

// Move a run that is still live to its end state, and its ticket's stage with it in one transaction. Only a cancel ends as cancelled:
// any other move applies to a running run in the same statement, so a cancel that lands after the last check is never turned back.
export function finishRun(db, id, state, parked = false) {
  const keepOpen = state === 'done' && (parked || db.runSteps(id).some(s => s.output?.keepOpen === true));
  if (state === 'cancelled') return db.moveRun(id, ['running', 'cancelling'], state);
  return db.moveRun(id, ['running'], state, keepOpen ? { reason: 'keep_open' } : {}) || db.moveRun(id, ['cancelling'], 'cancelled');
}

// The heartbeat renews the claim while a step runs, and it sees a cancel asked for from another process.
export async function executeRun(db, runId, engine, { ttl = (engine.policy ?? DEFAULT_POLICY).claimTtl, beat = Math.max(50, Math.floor(ttl / 3)), stopping = () => false, log = () => {}, onLost = () => {} } = {}) {
  const raw = db;
  const run = db.run(runId);
  const ticket = run && db.ticket(run.ticket);
  if (!run || !ticket) return { state: 'failed', error: `no run ${runId}` };
  const runbook = db.runbookOf(runId) ?? engine.runbooks?.[run.job]; // the run's own copy first
  if (!runbook) {
    // No runbook asks the owner like a failed step (src/failure.mjs): only his "Drop it" ends the run as failed.
    const error = `no runbook ${run.job}`, at = { ticket: ticket.id, run: runId, sid: `${run.job}/runbook`, error };
    log(error);
    recordFail(db, at);
    const word = heldFailure(db, at);
    if (word === 'drop') { finishRun(db, runId, 'failed'); return { state: 'failed', step: at.sid, error, dropped: true }; }
    let res = { state: 'waiting', step: at.sid };
    if (word === 'ask') {
      try { res = await askFailure(db, at, engine.adapters, engine.rules); }
      catch (e) { if (isLocalFault(e)) throw e; log(`${runId} failure not asked: ${e.message ?? e}`); res = holdFailure(db, at, e); }
    }
    finishRun(db, runId, 'waiting');
    return res;
  }
  let cancelled = false, lost = false;
  const epoch = run.epoch ?? 0;
  // The job's own handle: its step and entry writes are fenced by the epoch it holds, so a job that lost its run
  // (a sleep, a freeze) cannot write over the job that took it. onLost aborts the step in flight.
  db = raw.forRun(runId, epoch);
  const check = () => {
    if (raw.run(runId)?.state === 'cancelling') cancelled = true;
    else if (!raw.renewClaim(runId, epoch, ttl)) { if (!lost) { lost = true; try { onLost(); } catch {} } }
  };
  check();
  const timer = setInterval(() => { try { check(); } catch {} }, beat); // a beat the database refuses (busy, locked) is tried again
  timer.unref?.();
  let res;
  try {
    res = await runJob(db, { run: runId, runbook, ticket, runbooks: runbook.children ?? engine.runbooks, code: engine.code, waits: engine.waits, adapters: engine.adapters?.tracker ? { ...engine.adapters, tracker: engine.adapters.tracker.forDb?.(db) ?? engine.adapters.tracker } : engine.adapters, rules: engine.rules, policy: engine.policy, designJob: designJobFor(engine.adapters?.tracker, engine.runbooks), layout: engine.lanes ? layoutOf(engine.lanes, engine.slots, engine.pools ?? []) : null, shouldStop: () => cancelled || lost || stopping() });
  } catch (e) {
    if (isLocalFault(e)) {
      // The cut-off step is marked interrupted, as a planned stop does, so the fault does not use up its resume budget.
      try { raw.interruptSteps(runId); } catch {}
      clearInterval(timer);
      throw e; // a locked or full database or disk: the claim lapses and the run starts again
    }
    res = { state: 'failed', error: errorText(e) };
  }
  // A cancel ends the step's agent first, so the step fails: that failure is the cancel, never a question (a heartbeat may not have seen it).
  try { if (raw.run(runId)?.state === 'cancelling') cancelled = true; } catch {}
  // A failure the owner has not dropped asks him (src/failure.mjs): the run waits, and the ticket is not cancelled. A question that
  // cannot be stored never ends the run as failed (only "Drop it" cancels, owner, 2026-12-10): the step waits with its failure
  // and no question, the next pass asks again (runJob), and one engine alarm names the fault. A run taken over is left to its new job.
  let sid;
  // A proof check that failed asks no one (src/proof-read.mjs): its run ends failed, and the next check reads the proofs again. So does
  // a waiting run (src/waiting.mjs): its outcome is asked again after the wait.
  if (res.state === 'failed' && (run.job === PROOF_JOB || run.job === WAITING_JOB) && !cancelled && !lost) res = { ...res, dropped: true };
  try {
    if (res.state === 'failed' && !res.dropped && !cancelled && !lost) {
      sid = res.step ?? db.runSteps(runId).filter(s => ['failed', 'running'].includes(s.state)).at(-1)?.id ?? db.runSteps(runId).filter(s => s.state === 'waiting').at(-1)?.id ?? `${runbook.id}/${runbook.steps[0]?.id}`;
      const adapters = engine.adapters?.tracker ? { ...engine.adapters, tracker: engine.adapters.tracker.forDb?.(db) ?? engine.adapters.tracker } : engine.adapters;
      // The break is diagnosed from the run's record first (src/diagnose.mjs): an engine cause files a fix and waits on it, a known
      // fix runs, and only a cause in his classes, or none found, asks him; his question names the cause, and a fault sent back once by name.
      const at = { ticket: ticket.id, run: runId, sid, error: res.error, kind: res.kind, class: res.class, failed: res.failed, shape: res.shape, cause: res.cause, retryAt: res.retryAt };
      // No cause found: the step runs again after a growing wait, and after unknownTries the fault files a fix like an engine cause.
      recordFail(db, at); // stored before anything handles it
      let found = diagnose(db, at);
      const again = found ? null : unknownFault(db, at, engine.policy ?? DEFAULT_POLICY);
      found ??= again?.found ?? null;
      // An answer of the wrong shape that failed the same way a third time on one step is an engine fault: it goes to the repair path, not to a hold that runs it again every ten minutes.
      if (!found && at.shape && !ownerClass(at.class) && !isMatchBack(at.error) && sameFails(db, ticket.id, sid, at.error) >= SAME_SHAPE_FAILS) found = { where: 'engine', kind: 'repeated-shape', cause: `The step ended with the same fault ${SAME_SHAPE_FAILS} times: ${String(at.error ?? '').slice(0, 300)}` };
      const handled = again?.res ?? (found && await actOn(db, { ...at, runbook, found }, adapters, engine.rules));
      if (handled) res = handled;
      else { if (ownerClass(at.class) || OWNER_STOP.test(String(at.error ?? ''))) recordHandled(db, at, 'ask'); res = await askFailure(db, { ...at, cause: found?.cause ?? shapeCause(db, at) }, adapters, engine.rules); }
    }
  } catch (e) {
    if (isLocalFault(e)) { try { raw.interruptSteps(runId); } catch {} throw e; }
    log(`${runId} failure not asked: ${e.message ?? e}`);
    if (!e?.lost) {
      try { res = holdFailure(db, { ticket: ticket.id, run: runId, sid, error: res.error, kind: res.kind, class: res.class, failed: res.failed }, e, raw); }
      catch { res = { state: 'interrupted', step: sid }; } // the step could not be held: the run resumes on the next pass
    }
  } finally {
    clearInterval(timer);
  }
  if (db.run(runId)?.state === 'running' && db.run(runId).epoch !== epoch) lost = true;
  if (lost) { log(`${runId} lost its claim`); return { state: 'lost' }; }
  if (db.run(runId)?.state === 'cancelling') cancelled = true;
  if (cancelled) {
    raw.interruptSteps(runId); // the stopped job left its step running
    finishRun(db, runId, 'cancelled');
    res = { state: 'cancelled' };
  } else if (res.state === 'done') {
    // A review that wrote more work or asked keeps its outcome open (a keepOpen step output): it waits for its
    // children or the answer. The derived stage reads that. Work the owner put off is parked and not done: no pull request of the ticket
    // ever merged, and the run gave no finished work (a "Not now" to a side question, with the rest done, ends done).
    const parked = ![PROOF_JOB, REPORT_JOB, WAITING_JOB, engine.adapters?.tracker?.parentJob ?? 'review'].includes(run.job) && db.pr(runId) === null && !mergesOf(db, ticket.id).length
      && !db.runSteps(runId).some(s => gaveWork(s.output)) && (putOff(db, ticket.id) || putOffTicket(db, ticket.id));
    if (parked) park(db, ticket.id);
    finishRun(db, runId, 'done', parked);
  }
  else if (res.state === 'waiting') finishRun(db, runId, 'waiting');
  else if (res.state === 'withdrawn') {
    // It waits on its new blockers: ended as a withdrawal, which is no stop (src/stage.mjs), so the ticket is ready behind them.
    // What it waits for is kept with the stop, so the ticket starts again only when that ends (src/restart-gate.mjs).
    if (['waits', 'fix', 'moved'].includes(res.by)) recordStop(db, { id: runId, ticket: ticket.id }, res.by, res.by === 'moved' ? [res.moved] : res.on ?? []);
    db.moveRun(runId, ['running'], 'cancelled', { reason: 'withdrawn', by: res.by });
    res = { ...res, state: 'cancelled' };
  } else if (res.state === 'interrupted') {
    db.moveRun(runId, ['running'], 'interrupted');
  } else if (res.dropped) { db.addEntry({ ticket: ticket.id, kind: 'finding', body: { kind: 'fatal', class: 'other', ...res } }); finishRun(db, runId, 'failed'); }
  else { db.moveRun(runId, ['running'], 'interrupted'); res = { ...res, state: 'interrupted' }; } // a failure not dropped never ends the run: it resumes and asks
  // A run that ended (done, failed or cancelled) gives its worktree back; its
  // branch stays for the open pull request. A removal that fails changes nothing about how the run ended.
  if (FINISHED_RUN.includes(res.state)) {
    try {
      // What the save of this stop did is kept for the sweep, whose own call finds the folder gone and would otherwise record an empty save.
      const saved = await engine.adapters?.agent?.finish?.({ run: runId, done: res.state === 'done', ticket });
      if (saved && res.state !== 'done') db.kvJson(`finished:${runId}`, saved);
    }
    catch (e) { log(`${runId} worktree not removed: ${e.message ?? e}`); }
  }
  log(`${ticket.id} ${res.state}`);
  return res;
}

// `cause` (one of heat, order, pause, restart) ends the run withdrawn under it, so the ticket is ready again with no stop. `person` marks a cancel
// that a person made (the API, from a caller that is no build session): it stores `person` and the action as an entry. With neither, the
// cancel stores no cause: it is never given a made-up one, and `outcome-factory stops --no-cause` counts it. A cancel by a person, or with
// no cause, parks the ticket instead of stopping it: the run ends as withdrawn (keeping its own cause), the ticket's intent is held here, and
// the controller then writes one comment and Backlog in the tracker (src/status-write.mjs parkInTracker).
export function cancelRun(db, id, { cause = null, person = false } = {}) {
  const run = db.run(id);
  if (!run) throw httpError(404, 'no run');
  if (cause !== null && !CANCEL_CAUSES.includes(cause)) throw httpError(400, `cause must be one of ${CANCEL_CAUSES.join(', ')}`);
  // A repeat of a cancel (a lost response, a retry) is the same success: the run is already going or gone that way, and it keeps its first cause.
  // A person's cancel is authoritative: a run the engine is withdrawing keeps its cause, and the ticket is parked, so the planner never restarts it.
  if (['cancelling', 'cancelled'].includes(run.state)) { if (!cause) parkHere(db, run); return { ok: true, state: run.state }; }
  const to = run.state === 'running' ? 'cancelling' : ['waiting', 'interrupted'].includes(run.state) ? 'cancelled' : null;
  const by = cause ?? (person ? 'person' : undefined);
  if (to && db.tx(() => {
    const moved = db.moveRun(id, to === 'cancelling' ? ['running'] : ['waiting', 'interrupted'], to, { reason: 'withdrawn', ...(by && { by }) });
    if (moved && by === 'person') db.addEntry({ ticket: run.ticket, kind: 'person', key: `person:${id}`, body: { text: 'A person cancelled the run.', run: id, source: 'api' } });
    if (moved && !cause) parkHere(db, run);
    return moved;
  })) { db.wake(); return { ok: true, state: to }; }
  const now = db.run(id).state;
  if (['cancelling', 'cancelled'].includes(now)) return { ok: true, state: now };
  throw httpError(409, `run is ${now}`, { details: { state: now } });
}

// The engine's key for a repository an agent names: the key itself, or the repository's GitHub name (owner/name or name) or its
// folder name, so an agent that writes a repository GitHub name for the key "outcome-factory-app" still moves the ticket (2026-12-12).
export function repoKey(name, known, info = null) {
  const want = String(name ?? '').trim().toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!want) return null;
  const key = known.find(r => r.toLowerCase() === want);
  if (key) return key;
  const tail = s => String(s ?? '').toLowerCase().split('/').filter(Boolean).at(-1);
  return known.find(k => { const r = info?.[k]; return r && [String(r.github ?? '').toLowerCase(), tail(r.github), tail(r.path)].includes(want); })
    ?? known.find(k => { const r = info?.[k]; return r && tail(r.github) === tail(want); }) ?? null;
}

// The newest pick question of a ticket that no live run holds and that nothing has settled: not filed, not read by a pick step, not
// closed, and not followed by a newer question. Returns the pick state a waiting step keeps ({ round, out }) or null.
export function orphanPick(db, ticket, run) {
  const qs = db.entries(ticket, 'question');
  const q = qs.at(-1);
  if (!Array.isArray(q?.body?.picks) || !q.body.picks.length) return null;
  const round = q.round, key = `answer:${ticket}:${round}`;
  if (pickClosed(db, ticket, round)) return null;
  if (db.entries(ticket, 'pick').some(e => e.body?.round === round)) return null;
  if (db.entries(ticket, 'instruction').some(e => e.body?.given === key)) return null;
  const holder = db.runsOf(ticket).find(r => r.id !== run && r.state === 'waiting' && db.waitingStep(r.id)?.output?.picks?.round === round);
  if (holder) return null;
  return { round, out: { findings: q.body.picks } };
}

// The kind of a fault, from its message: counts and line numbers dropped, so "1 new ticket names no repository" and "7 new tickets
// name no repository" are one kind, and "line 2 is not met" another.
const ONE = { tickets: 'ticket', lines: 'line', names: 'name', are: 'is', have: 'has' };
export const faultKey = m => String(m ?? '').toLowerCase().replace(/\d+(?:,\s*\d+)*/g, '#').replace(/\b(tickets|lines|names|are|have)\b/g, w => ONE[w]).replace(/\bname\b/g, 'names').replace(/\s+/g, ' ').trim().slice(0, 120);
