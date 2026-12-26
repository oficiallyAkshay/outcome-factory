// The job runner. A job is a typed runbook of code, agent, wait and workflow steps.
// Steps are durable: a finished step never runs again, so a crash resumes at the first unfinished step.
import { failedReceipts, RECEIPT_BACK } from './evidence-files.mjs';
import { recordStop } from './restart-gate.mjs';
import { assertValid } from './schema.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { readFileSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { isDesign, designFaults, hashesOf, stepsLine, ASK_DESIGN } from './design-gate.mjs';
import { keep, pictured, unpictured, unpaired, stitched, doubtful, dropCode, lookFaults, ASK_AGAIN, ASK_PAIR, ASK_SHOWS, ASK_SPLIT, ASK_ALIKE, ASK_ALIKE_ONE } from './pictures.mjs';
import { findingsOf, pickQuestion, filePicks, picksOf, pickGated, pickRequired, declaresNoFindings, cutFindings, mendFindings, CUT_BACK, backList, heldWord, withdrawnOf, keepHeld, CHOICES } from './picks.mjs';
import { aboutLook, takeInstructions, giveInstructions, raise, classOf, answerInstruction, titled, titleFaults, readingFaults, ASK_TITLE, sendBack, answeredAsks, pickedBefore, asksWhichFixes, pickClosed } from './questions.mjs';
import { httpError } from './http-error.mjs';
import { choiceFaults, pairFaults, askAgain, isThing, reportFaults, settledFaults, askSettled, engineActs, askEngineAct, skipsCheck, SKIP_BACK } from './choice-rules.mjs';
import { keepPage, PAGE_BACK, PAGE_BYTES, pageLack, PAGE_ASK, changedHtml } from './pages.mjs';
import { run as outboundRun } from '../adapters/outbound.mjs';
import { previewLack } from './preview.mjs';
import { isDocument, keepDocument, documentsOf, lostDocument, textOf } from './documents.mjs';
import { settleGenerated, commitOnMain, branchFor } from '../adapters/agent/worktree.mjs';
import { deleteLeftovers } from './leftover-branches.mjs';
import { stayHere, isAway, placeOf, movedHere } from '../adapters/agent/cells.mjs';
import { REMOTE_GRACE, REWRITE_WHY } from '../adapters/agent/remote.mjs';
import { billingHold, billingKey, inNoStream } from './router.mjs';
import { MERGE_TEXT } from './error-kind.mjs';
import { planWait, applyMove } from './wait-link.mjs';
import { classify, isAgentTimeout, isLocalFault, isRateFault, isServerFault, isStopFault, isTrackerLimit } from './error-kind.mjs';
import { askFailure, failureAnswer, holdFailure, heldFailure } from './failure.mjs';
import { openCause, joinHold, labelsOf, blockedCause } from './cause.mjs';
import { fault } from './engine-alarm.mjs';
import { causeOf, causeKey, grantedRound, unperformed, askUnperformed } from './ask-cause.mjs';
import { PROOF_JOB } from './proof-read.mjs';
import { liveCheck } from './live-check.mjs';
import { keyless, CANCEL_CAUSES, CLOSED_TICKET } from './stage.mjs';
import { createHash } from 'node:crypto';
import { seenAsk, seenFaults, hasMock, SEEN_BACK } from './seen-build.mjs';
import { askBuildFindings, gateFailed, GATE_BACK, GATE_AGREE, NEEDS_BACK, FINDINGS_BACK, needsOwner } from './build-findings.mjs';
import { recordFailedStep, recordFault } from './fault-record.mjs';
import { ownerClass, OWNER_STOP, handledSince, recordFail, recordHandled, retryText, isVerdict, sameFails, SAME_SHAPE_FAILS } from './step-fails.mjs';
import { diagnose, fileFix, retryTag, retryInstruction, shapeCause, noRebaseKey, settledMergeKey } from './diagnose.mjs';
import { releaseAsk, releaseCame } from './release-wait.mjs';
import { time, question, event, backoff as capped } from './until.mjs';
import { redWhy } from './main-red.mjs';
import { laterAt } from './merge-turn.mjs';
import { QUIET, farRuns, quietUntil, quietFault, quietCame } from './quiet-wait.mjs';
import { lookThing, readersOf, NO_THING, PAST_TIME } from './moot.mjs';
import { LOOK, lookMs, lookUntil, lookCame, LOOK_BACK, timeOnly, TIME_BACK, BACKGROUND_MAX_MS, namesOwner, OWNER_BACK, ownerQuestion } from './look-again.mjs';
import { holdArchived, stillArchived, archivedUntil } from './archived-wait.mjs';
import { dropForeignPr } from './pr-home.mjs';
import { walkEndChecks, mergeTargets, branchMoved, noteProof, redosOf } from './end-checks.mjs';
import { parkHere } from './status-write.mjs';
import { heldAt } from './spread.mjs';
import { errorText } from './error-text.mjs';

export { mergeTargets };

const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain' };
const typeOf = f => TYPES[extname(f).toLowerCase()] ?? 'application/octet-stream';
// The question a pick makes when its repository is not in the config.
// The local test scope of every fix round the engine sends back (failed checks, a conflict, a diagnosed rebase): at most the tests
// of the files the round changed. The required CI check runs the whole suite on the push, so a developer machine never runs it.
// The public scan reads the patch of every commit of the branch: a refusal in an earlier commit stays after a fix commit on top, so a fix round that only adds commits never clears it.
export const SCAN_REFUSED = /spillproof ci: refused:/;
// A format check prints the lines it would change (rustfmt: "Diff in <file>:<line>:", gofmt: "diff -u", prettier: "[warn] <file>"); the tool, not a hand edit, makes them right.
export const FORMAT_FAILED = /^Diff in \S+:\d+:|^diff -u |^\[warn\] \S+\.\w+$|Code style issues found/m;
export const FORMAT_TEXT = 'A format check failed: run the formatter of that language over the whole project (cargo fmt, gofmt, prettier) and commit what it changes, so every file the check names is rewritten by the tool, never by hand.';
export const SCAN_SQUASH = 'The public scan refused a line that an earlier commit of this branch added. The scan reads every commit of the branch, so a new commit on top never clears it. Write the refused text another way in the files, then make the branch one commit of the same tree: merge origin/main, git reset --soft to the base, git commit, and push it with git push --force-with-lease: the branch on the remote still holds the refused commit, so a plain push is refused, and merging that old head back into the branch brings the refused commit back into the scan, so never do that. Check with git log -p main..HEAD, not only git diff main.';
export const SCOPED_TESTS = 'Run each test file that covers a file you changed (the test files of the files you changed), each by path. Never run the full test command, a whole test folder or the whole suite: CI runs it on the push.';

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

export async function runJob(db, { run, runbook, ticket, runbooks = {}, code = {}, waits = {}, adapters = {}, rules = {}, shouldStop = () => false, policy = {}, cap = policy.outputCap ?? DEFAULT_POLICY.outputCap, resumes = policy.resumes ?? DEFAULT_POLICY.resumes, scope = '' }) {
  // `children` is the run's own copy of the runbooks it reaches (bundleOf), not a runbook field.
  assertValid('runbook', (({ children, ...rb }) => rb)(runbook));
  const outputs = {};
  await dropForeignPr(db, { run, runbook, ticket, adapters, scope });
  for (const step of runbook.steps) {
    // A nested run of a runbook is scoped to the step that runs it, so a runbook twice in one run keeps two sets of rows.
    const sid = `${scope}${runbook.id}/${step.id}`;
    let prior = db.step(run, sid);
    // A read step whose saved output an older engine cut runs again: the run goes on with the whole list (steps.mjs, reads).
    if (prior?.state === 'done' && isCut(prior.output) && step.kind === 'code' && code[step.run]?.reads) { db.setStep(run, sid, 'redo'); prior = db.step(run, sid); }
    if (prior?.state === 'done') { outputs[step.id] = prior.output; continue; }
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
      if (said.where.ticket !== ticket.id) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `answer:${ticket.id}:${said.where.ticket}:${said.where.round}`, body: { text: answerInstruction(db.entries(said.where.ticket, 'question').find(x => x.round === said.where.round)?.body?.text, said.choice, said.words) } });
      // "Try again" on a step that sends work back to an agent step (onConflict, onFail) starts a new agent round with the failure and his
      // words, and the redo count starts again from his answer; before, the wait only looked again and asked again in seconds (owner, 2026-12-10).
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
    // The once-only send-backs of this try (src/diagnose.mjs retryTag): each "Try again" of the owner gives them once more.
    const at = `${run}:${sid}${retryTag(db, ticket.id, run, sid)}`;
    const ctx = { db, run, ticket, outputs, key: `${run}/${sid}`, step: { ...step.with, ...step } };
    // An agent step with `when` starts its agent only when that code check says yes; else it is done with nothing to give.
    if (step.when) {
      const go = code[step.when];
      if (!go) throw new Error(`no code step: ${step.when}`);
      if (!(await go(ctx))) { db.setStep(run, sid, 'done', { skipped: true }); outputs[step.id] = { skipped: true }; continue; }
    }
    if (step.kind === 'wait') {
      const r = await waitStep(db, { run, sid, step, ctx, prior, ticket, runbook, scope, waits, adapters, rules, policy });
      if (r) return r;
      outputs[step.id] = true; continue;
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
      recordFailedStep(db, { ticket: ticket.id, run, sid, e: error, found: null });
      return { state: 'failed', step: sid, error };
    }
    // A ticket the tracker already closed stays done while the run finishes.
    if (step.kind !== 'workflow' && db.ticket(ticket.id)) db.refreshStage(ticket.id);
    if (prior?.state === 'waiting' && prior.output?.asked) {
      const a = db.entries(ticket.id, 'answer').find(x => x.round === prior.output.asked);
      if (a) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `answer:${ticket.id}:${prior.output.asked}`, body: { text: answerInstruction(prior.output.question, a.body?.choice, a.body?.text) } });
    }
    // A blocked step that joined another ticket's question (the same missing browser) takes that answer as its own instruction.
    const joined = prior?.state === 'waiting' && !prior.output?.failure ? prior.output?.joins : null;
    if (joined) {
      const a = db.entries(joined.ticket, 'answer').find(x => x.round === joined.round);
      if (a) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `answer:${ticket.id}:${joined.ticket}:${joined.round}`, body: { text: answerInstruction(prior.output.question, a.body?.choice, a.body?.text) } });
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
    // A step that waited to look again at something that still ran (src/look-again.mjs) is told it is time for that look.
    const look = prior?.state === 'waiting' && step.kind === 'agent' ? prior.output?.look : null;
    if (look) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `look:${run}:${sid}:${look.n}`, body: { text: lookCame(look) } });
    // The run waits for its next look and holds no slot: a waiting run is no working run (src/router.mjs workingRuns).
    // background: the run waits for a command it started on its own machine; that machine is kept for the look, up to 2 hours
    // (adapters/agent/cells.mjs backgroundOn).
    const lookLater = (minutes, reason, background = false, thing = null) => {
      const l = { n: (look?.n ?? 0) + 1, reason: String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300), ...(background && { background: true }) }, ms = Math.min(lookMs(minutes, l.n), background ? BACKGROUND_MAX_MS : Infinity);
      db.addEntry({ ticket: ticket.id, kind: 'note', key: `looks-again:${run}:${sid}:${l.n}`, body: { text: `Waits to look again in ${Math.round(ms / 60_000)} minutes${l.reason ? `: ${l.reason}` : ''}. It holds no slot while it waits, and nothing is filed.${background ? ' Its background work keeps its machine up until then.' : ''}` } });
      db.setStep(run, sid, 'waiting', { look: l, ...(thing ? { thing } : {}), until: lookUntil(db, ms) });
      return { state: 'waiting', step: sid, look: l };
    };
    // A look while the branch holds commits not on main comes after the merge (live, 2026-12-22: two finished builds stood still for
    // about an hour, each waiting here for what only its own merge could bring, and the merge comes after this step). The step ends
    // done with the look marked, the run goes on through push, checks and merge, and then waits (lookAfterMerge below).
    const pushLater = runbook.steps.slice(runbook.steps.indexOf(step) + 1).find(x => x.run === 'github.push');
    // A wait that cannot come after a merge (nested run, no push step after this one, or a branch that cannot be read now) says so on the
    // ticket when it can see work on the branch: no ticket waits on its own unmerged work without a plain reason (OSS-4364).
    const mergesFirst = async o => {
      const probe = pushLater ?? runbook.steps.find(x => x.run === 'github.push');
      const moved = probe ? await branchMoved(adapters, db.ticket(ticket.id) ?? ticket, o ?? {}, probe) : null;
      if (!scope && pushLater && moved === true) return true;
      if (moved === true || (moved === null && probe)) {
        const why = moved === true ? (scope ? 'this step runs inside another run, so no push step follows it' : 'no push step follows it') : 'the branch cannot be read now';
        db.addEntry({ ticket: ticket.id, kind: 'note', key: `wait-unmerged:${run}:${sid}:${look?.n ?? 0}`, body: { text: `Waits with work on its branch that main does not hold and no pull request is opened first: ${why}.` } });
      }
      return false;
    };
    const lookAfter = (minutes, reason, thing = null) => ({ ...(thing ? { thing } : {}), lookIn: Number.isFinite(minutes) ? minutes : null, reason: String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300), n: (look?.n ?? 0) + 1 });
    let tries = 0;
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
    const refuse = (key, text, extra = {}) => db.addEntry({ ticket: ticket.id, kind: 'instruction', key, body: { text, ...sessionOf(db, ticket.id, run, step.id), ...extra } });
    // Each redo of this run (a conflict or failed checks sends the build again) opens its once-only send-backs of the answer's shape again
    // (as src/end-checks.mjs undoneBack does): a send-back used up by an earlier round never stops the redo's own fault. Redos are bounded.
    const redoTag = () => { const n = redosOf(db, ticket.id, run); return n ? `:redo${n}` : ''; };
    // Why the step starts (src/db.mjs START_WHY): from what it was left in, then a send-back or a retry. Only a start anew counts toward a loop.
    let why = { running: 'restart', interrupted: 'resume', waiting: 'answer', redo: 'redo', failed: 'retry' }[prior?.state] ?? 'first';
    for (;;) {
      // A run that moved to this machine (stayHere) goes on only into a local cell the controller gives it (src/place.mjs goOn): it
      // waits here, which gives its cell back, and the controller's resume asks for a free one like any waiting run's.
      if (step.kind === 'agent' && movedHere(db, run)) {
        db.setStep(run, sid, 'waiting', { until: time(db.now()), movedHere: true });
        return { state: 'waiting', step: sid, movedHere: true };
      }
      db.setStep(run, sid, 'running');
      db.startedStep(run, sid, why);
      why = 'send-back';
      try {
        let out, live = null, since = null;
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
          // Ticket text that changed since the run's last agent step is read again: this step gets the new text and a
          // note says so. Nothing started is cancelled.
          live = db.ticket(ticket.id) ?? ticket;
          const lastBrief = db.runInputs(run).filter(i => i.role === 'brief').at(-1);
          if (lastBrief && String(db.blob(lastBrief.hash)?.data) !== `${live.title ?? ''}\n${live.body ?? ''}`)
            db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `changed:${run}:${sid}:${live.updated}`, body: { text: 'The ticket text changed since your last step. Read the new text above and change your work to match it.' } });
          const taken = [];
          const instructions = takeInstructions(db, ticket.id, run, sid, taken);
          // Only send-backs pending: the step resumes the session they name. Any other news (an answer, a changed ticket) starts fresh.
          const pending = db.entries(ticket.id, 'instruction').filter(x => taken.includes(x.key));
          const resume = pending.length && pending.every(x => x.body.session) ? pending.at(-1).body.session : undefined;
          // A step that goes on in an earlier step's session (`session`: that step's id) gets its whole prompt in that session.
          const follows = !resume && step.session ? sessionOf(db, ticket.id, run, step.session).session : undefined;
          // The run package carries the kept lessons of the ticket's scope and the recent merges on the paths its text
          // names (a failed read leaves them out; the run goes on); lessons the agent returns are proposed for its repository.
          // An outcome review has no repository of its own: its run package then holds no recent merges.
          const hub = (() => { try { return adapters.githubFor?.(ticket) ?? adapters.github; } catch { return null; } })();
          const merges = await Promise.resolve(hub?.recentMerges?.(namedPaths(`${live.title ?? ''}\n${live.body ?? ''}`))).catch(() => []) ?? [];
          const ownMs = adapters.agent.limitMs?.(step);
          const agentLimit = Number.isFinite(ownMs) ? ownMs : step.timeout ? step.timeout * 1000 : policy.stepTimeout;
          // A run placed on the other machine waits past the limit as long as its remote call does, and a minute more: the job service
          // there stops the job at the same limit, saves its edits and pushes them, and only then does the step go on here from them.
          // Cut at the limit here, the job was cancelled first and the run went back there (live, 2026-12-22).
          const farGrace = isAway(db, run) ? REMOTE_GRACE + 60_000 : 0;
          // A deadline that fires aborts the agent's process group, so a retry never runs beside a live agent.
          const stop = new AbortController();
          // The base branch tip on the remote before and after the step: a move with no merged pull request is an agent's
          // own push (a hook skipped with --no-verify). The run stops with a fault; a failed read checks nothing.
          const baseAt = await Promise.resolve(hub?.baseHead?.()).catch(() => null);
          let threw = null;
          since = db.entrySeq();
          try { out = await withDeadline(() => adapters.agent.run({ db, runbook, step, index: step.index, ticket: live, run, outputs, instructions, resume, follows, lessons: db.lessonsFor(ticket).map(l => l.text), merges, signal: stop.signal }), agentLimit > 0 ? agentLimit + 2 * (policy.killGrace ?? DEFAULT_POLICY.killGrace) + farGrace : 0, `agent step ${step.id}`, () => { cutByLimit(db, run); stop.abort(); }, 'transient', { agentTimeout: true }); }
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
        const c = { db, run, sid, at, step, runbook, ticket, adapters, rules, cap, out, live, since, heldKey, refuse, dirOf, held, askPicks, lookLater, mergesFirst, lookAfter, capOutput };
        const walked = await walkEndChecks(c);
        if (walked.again) continue;
        if (walked.fail) return failStep(db, run, sid, walked.fail, rules.classes);
        if (walked.end) return walked.end;
        db.setStep(run, sid, 'done', c.out);
        outputs[step.id] = c.out;
        break;
      } catch (e) {
        if (isLocalFault(e)) throw e;
        noteProof(db, ticket, `${run}:${step.id}`, e?.proof);
        // The agent ends behind other tickets: they become its blockers, in the tracker and on the board, and the run is withdrawn,
        // so the ticket reads ready, held by them, and its next run carries on from this branch. Nothing is asked.
        // The agent waits for a condition, not for tickets (src/quiet-wait.mjs): this run alone is held and looks again by itself.
        // The tickets it may also name get no link.
        if (e?.waiting?.condition === LOOK && step.kind === 'agent') {
          // A look-again names what it watches as a typed thing (src/thing.mjs): one without it goes back once with the field to give, then
          // fails as a wrong shape. A thing that has ended is refused with its state and where its result is (as a closed-ticket wait is).
          let watch = await lookThing(db, e.waiting.watches, { readers: readersOf({ db, adapters, rules }), ticket: db.ticket(ticket.id) ?? ticket, reason: e.waiting.reason });
          if (watch.fault) {
            if (refuse(`wait-watch:${at}${redoTag()}`, `You ended with "waitsFor":"${LOOK}", but ${watch.fault}. Give "watches": what the look is for, as {"type":"ticket","id":"<id>"}, {"type":"pull-request","repo":"<owner/name>","number":<n>}, {"type":"release","tool":"<tool>"} or {"type":"process","pid":<pid>} (a job you started in the background is a process). A wait only for time to pass is {"type":"time","at":<the end time, within 24 hours>} with its reason in "result". Words are never the thing. Send the whole RESULT line again.`)) continue;
            // A look that names a time already past is the same: nothing to wait for, so the engine sets the look. A look that names no thing at all, still bare after its send-back (the redo of a run gets the send-back again), is no reason to stop
            // the run: the engine sets the time of the look itself, as it does for a part left undone, longer at each look.
            if (watch.fault !== NO_THING && watch.fault !== PAST_TIME) return failStep(db, run, sid, Object.assign(new Error(`the agent waits to look again and names no typed thing it watches: ${watch.fault}`), { kind: 'fatal', shape: true }), rules.classes);
            const ms = lookMs(Number(e.waiting.lookIn), (look?.n ?? 0) + 1);
            watch = { thing: { type: 'time', at: db.now() + ms }, ms };
          }
          // A wait for time that says the owner must answer opens his question (src/look-again.mjs namesOwner): sent back once, then the engine asks.
          if (watch.thing?.type === 'time' && namesOwner(e.waiting.reason)) {
            if (refuse(`wait-owner:${at}${redoTag()}`, OWNER_BACK)) continue;
            const q = ownerQuestion(e.waiting.reason, ticket.id);
            const round = await raise(db, ticket.id, { need: { kind: 'step', step: sid }, ...q }, adapters, rules);
            db.setStep(run, sid, 'waiting', { asked: round, question: q.text, until: question(ticket.id, round) });
            return { state: 'waiting', step: sid, asked: round };
          }
          if (timeOnly(db, db.ticket(ticket.id) ?? ticket, watch)) {
            // Merged already: nothing is left to do but read the proof's number, so a repeat of the wait ends the step done (a look after the
            // merge, a look resumed after a redo). Before the merge the send-back is once, and a second answer stands.
            const merged = look?.merged || db.eventsOf([ticket.id]).some(x => x.type === 'pr.merged');
            if (merged) { const o = { status: 'done', result: String(e.waiting.reason ?? '') }; db.setStep(run, sid, 'done', o); outputs[step.id] = o; break; }
            if (refuse(`wait-time-proof:${at}${redoTag()}`, TIME_BACK)) continue;
          }
          if (watch.gone) {
            const prs = watch.thing.type === 'ticket' ? db.eventsOf([watch.thing.id]).filter(x => x.type === 'pr.merged').map(x => x.payload?.number).filter(Boolean) : [];
            const where = prs.length ? `its result is in merged pull request ${prs.join(', ')}` : 'find its result on the main branch and in the repository';
            if (refuse(`wait-gone:${at}${redoTag()}`, `You ended with "waitsFor":"${LOOK}", but what you watch has ended: ${watch.gone}. A look would find nothing new. ${where}. Read that result and go on with the work, or end with the real fault. Send the whole RESULT line again.`)) continue;
            // The send-back is used (an earlier round, or this one) and the thing is still gone: the engine sets the time of the look itself, as for a
            // bare or past look. What the agent waited for has ended, so the look finds its result. The run never stops on it.
            const ms = lookMs(Number(e.waiting.lookIn), (look?.n ?? 0) + 1);
            watch = { thing: { type: 'time', at: db.now() + ms }, ms };
          }
          if (!(await mergesFirst(e.waiting))) return lookLater(watch.ms ? watch.ms / 60_000 : Number(e.waiting.lookIn), e.waiting.reason, e.waiting.background === true, watch.thing);
          const o = { status: 'done', result: String(e.waiting.reason ?? ''), lookAfter: lookAfter(watch.ms ? watch.ms / 60_000 : Number(e.waiting.lookIn), e.waiting.reason, watch.thing) };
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
            (t && (['done', 'stopped'].includes(t.stage) || CLOSED_TICKET.includes(t.intent)) ? gone : still).push(b);
          }
          if (gone.length && !still.length) {
            const state = gone.map(b => {
              const prs = db.eventsOf([b]).filter(x => x.type === 'pr.merged').map(x => x.payload?.number).filter(Boolean);
              return `${b} is already done or cancelled${prs.length ? `, its result is in merged pull request ${prs.join(', ')}` : ', find its result on the main branch'}`;
            }).join('; ');
            if (refuse(`wait-closed:${at}${redoTag()}`, `You ended with status waiting, but every ticket you named is already done or cancelled, so a wait would end at once. ${state}. Nothing holds you: read that result and go on with the work, or end with the real fault. Send the whole RESULT line again.`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the agent waits on ${gone.join(', ')}, which are already done or cancelled`), { kind: 'fatal', shape: true }), rules.classes);
          }
          on = still;
          // A wait on a ticket in no work stream would never end (live, 2026-12-18: a run filed its prerequisite with no parent and
          // waited a day on it). It is refused here, where the wait is written; the tracker's read is newer than the board's row.
          const loose = [];
          for (const b of on) {
            const t = await adapters?.tracker?.read?.(b) ?? db.ticket(b);
            if (t && !['done', 'stopped'].includes(t.stage) && !CLOSED_TICKET.includes(t.intent) && inNoStream(db, rules.lanes, t)) loose.push(b);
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
        if (kindOf(e) === 'transient' && step.kind === 'code') {
          const held = await holdMerge(db, { run, sid, ticket, e, adapters });
          if (held) return held;
        }
        if (kindOf(e) === 'transient' && transientLeft(prior, policy, e))
          return holdTransient(db, { run, sid, prior, e, policy });
        const waiting = step.kind === 'agent' ? held() : null;
        if (waiting) return await askPicks(waiting.found, waiting.out, waiting.shots);
        if (e?.sendBack) {
          const to = (step.kind === 'agent' ? step : runbook.steps.slice(0, runbook.steps.indexOf(step)).findLast(x => x.kind === 'agent'))?.id;
          const back = to && redo(db, { run, runbook, ticket, step, sid, scope, to, text: e.sendBack, owner: e.ownerKey, rewrites: !!e.rewrites });
          if (back) return back;
        }
        // A fault that already names its cause (a private word the build kept after its send-backs) is diagnosed at once: no retry, no redo.
        // So is a branch GitHub cannot rebase: no retry clears it, and its one send-back is the diagnosed one.
        if (e?.final || e?.noRebase) return failStep(db, run, sid, e, rules.classes);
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
  const looks = !scope && lookAfterMerge(db, { run, runbook, ticket, outputs });
  if (looks) return looks;
  // A live check the build handed over: the run waits here for it, on no machine (src/live-check.mjs).
  const live = runbook.id === PROOF_JOB ? null : liveCheck(db, { run, runbook, ticket, outputs, scope });
  if (live?.fail) return failStep(db, run, live.step, new Error(live.fail), rules.classes);
  return live ?? { state: 'done', outputs };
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
      try { db.kvDelete?.(`mlook:sig:${run}`); } catch {}
      return holdTransient(db, { run, sid, prior, e: e2, policy });
    }
  }
  // What the wait last read (ctx.said: its pull request and what it waits for) stays on the step for the explainer.
  // ctx.soon (ms): the next named deadline of the wait, for an end no event and no change of the pull request says.
  if (!met) { db.setStep(run, sid, 'waiting', { ...(check.wake ? { wake: check.wake, ...(ctx.said && { said: ctx.said }) } : {}), until: ctx.until ?? event(check.wake, { at: ctx.soon > 0 ? db.now() + ctx.soon : null }) }); return { state: 'waiting', step: sid }; }
  db.setStep(run, sid, 'done', true);
  return null;

  async function reactToWait(e) {
    if (isLocalFault(e)) throw e; // a locked or full database or disk: the job ends, the claim lapses, the run starts again
    // A short fault (network, a 5xx, a GraphQL error, a rate limit) never fails a wait: the step waits and
    // checks again after a backoff that grows with each fault in a row.
    // One exception: a merge refused for its own checks or a red main is a wait on those, never a timed retry.
    if (kindOf(e) === 'transient') {
      const held = check.wake?.includes('pr.merged') && await holdMerge(db, { run, sid, ticket, e, adapters });
      return held || (transientLeft(prior, policy, e) ? holdTransient(db, { run, sid, prior, e, policy }) : failStep(db, run, sid, e, rules.classes));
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
    // A conflict only in generated files (lock files, changelogs) is settled here, with no session: the wait checks again.
    // Where only rebase merges are allowed it rebases, so the branch never holds a merge commit GitHub refuses; a merge commit the
    // engine makes elsewhere is recorded, and never uses up the build's one send-back for a branch GitHub cannot rebase (src/diagnose.mjs).
    const cwd = e?.conflict && (await adapters.agent?.dir?.({ run, ticket }));
    const hub = () => adapters.githubFor?.(ticket) ?? adapters.github;
    let screened = null; // the push screen refused the engine's own push: no conflict is left to settle, the build must change its text
    if (cwd && transientLeft(prior, policy, e) && (await settleGenerated({ cwd, timeout: policy.pushTimeout, branch: branchFor(ticket.id, adapters.agent.branchPrefix), generated: rules.generated, base: rules.agentBase, remote: rules.agentRemote,
      rebase: !!(await Promise.resolve(hub()?.rebaseOnly?.()).catch(() => false)),
      merged: commit => { const k = settledMergeKey(run); db.addEntry({ ticket: ticket.id, kind: 'finding', key: `${k}${db.keyed(k).length + 1}`, body: { run, step: sid, commit } }); },
      push: ({ lease } = {}) => hub().push({ branch: branchFor(ticket.id, adapters.agent.branchPrefix), cwd, base: rules.agentBase, remote: rules.agentRemote, ticket: ticket.id, ...(lease !== undefined && { lease }) }) }).catch(err => { if (err?.faultCause === 'push-screen-refused') screened = err; const k = `settle-failed:${run}:${sid}:`; db.addEntry({ ticket: ticket.id, kind: 'finding', key: `${k}${db.keyed(k).length + 1}`, body: { run, step: sid, error: String(err?.message ?? err) } }); return false; }))) return holdTransient(db, { run, sid, prior, e, policy });
    if (screened) {
      const to = step.onConflict ?? runbook.steps.slice(0, runbook.steps.indexOf(step)).findLast(x => x.kind === 'agent')?.id;
      const back = to && redo(db, { run, runbook, ticket, step, sid, scope, to, text: screened.sendBack, owner: screened.ownerKey });
      return back || failStep(db, run, sid, screened, rules.classes);
    }
    // A branch GitHub cannot rebase, in a repository that takes only rebase merges: the engine makes its one commit on main itself,
    // with no agent step and no slot. Once for each head; what it cannot do (a conflict, a branch that moved) goes to the build.
    if (e?.noRebase && e.head && !db.entrySeq(`own-commit:${run}:${e.head}`)) {
      const dir = await Promise.resolve(adapters.agent?.dir?.({ run, ticket })).catch(() => null), branch = branchFor(ticket.id, adapters.agent?.branchPrefix);
      const note = body => db.addEntry({ ticket: ticket.id, kind: 'finding', key: `own-commit:${run}:${e.head}`, body: { run, step: sid, ...body } });
      if (dir && await Promise.resolve(hub()?.rebaseOnly?.()).catch(() => false)) {
        const made = await commitOnMain({ cwd: dir, timeout: policy.pushTimeout, branch, head: e.head, title: e.title, base: rules.agentBase, remote: rules.agentRemote,
          push: ({ lease } = {}) => hub().push({ branch, cwd: dir, base: rules.agentBase, remote: rules.agentRemote, ticket: ticket.id, ...(lease !== undefined && { lease }) }) })
          .catch(err => { note({ error: String(err?.message ?? err) }); return null; });
        if (made) { note({ same: made.same }); return holdTransient(db, { run, sid, prior, e: Object.assign(new Error(`the engine made one commit of the branch on the newest main${made.same ? '' : ' (main was merged in first)'}`), { retryAt: db.now() + 30_000 }), policy }); }
        if (made === false) note({ error: 'not made: the branch moved since the check, or main conflicts' });
      } else note({ error: 'no checkout, or not a rebase-only repository' });
    }
    // A red check on a branch that lacks the newest main is run again on the branch brought up to date, once for each head,
    // before any fix round: a test that main has fixed since (a timing flake) cannot be cured by a round on this branch (OSS-4744); main can fix it after the first update, so each failing head earns its own.
    // An update that fails (a conflict) goes on to the fix round, which resolves it.
    // A test that failed before an update of this run and fails again is the branch's own: it goes to its fix round at once, with no
    // more update and no rerun (OSS-5955: each update makes a new head, so "once for each head" never ended while main moved). Only other
    // tests: two updates in a run; no test named in the log: one. An update recorded with no names (before names were kept) counts as that one.
    const failedNames = (e?.failedTests ?? []).map(t => t?.name).filter(Boolean);
    const updates = e?.checksFailed ? db.entries(ticket.id, 'finding').filter(x => x.key.startsWith(`catchup:${run}:${sid}:`)) : [];
    const seen = new Set(updates.flatMap(x => x.body?.tests ?? []));
    const ownFault = updates.length > 0 && (updates.some(x => !Array.isArray(x.body?.tests)) || failedNames.some(n => seen.has(n)));
    if (e?.checksFailed && e.head && e.pr && !ownFault && updates.length < (failedNames.length ? 2 : 1)) {
      const gh = adapters.githubFor?.(ticket) ?? adapters.github, key = `catchup:${run}:${sid}:${e.head}`;
      if (!db.entrySeq(key) && await Promise.resolve(gh?.behindBase?.(e.pr)).catch(() => false)) {
        const moved = await Promise.resolve(gh.updateBranch?.(e.pr)).then(() => true, () => false);
        if (moved) {
          db.addEntry({ ticket: ticket.id, kind: 'finding', key, body: { updated: e.pr, head: e.head, tests: failedNames } });
          db.setStep(run, sid, 'waiting', { ...(check.wake ? { wake: check.wake, said: { pr: e.pr, on: 'checks' } } : {}), until: event(check.wake) });
          return { state: 'waiting', step: sid };
        }
      }
    }
    // The first failure on a head no fix round has touched, or a fix round that left the head as it was, runs the failed jobs
    // again, once, instead of a new agent round (a flaky job, or a fault outside the branch: OSS-4733 spent its fix rounds on a
    // timing-sensitive test that main had fixed). The heads before and after are recorded.
    if (e?.checksFailed && e.head) {
      const rounds = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`));
      const before = rounds.at(-1)?.body.head;
      const key = `rerun:${run}:${sid}:${e.head}`;
      const untouched = rounds.length === 0 && typeof (adapters.githubFor?.(ticket) ?? adapters.github)?.rerunFailed === 'function';
      // The head the last fix round made fails once the rounds are spent: that failure runs again once before the engine files a
      // fault, since a timing-sensitive test of another change can fail the third head alone (OSS-4722, pull request 868).
      const spent = rounds.filter(x => !x.body?.conflict && !x.key.includes(':retry:')).length >= (step.maxRedo ?? 2) && typeof (adapters.githubFor?.(ticket) ?? adapters.github)?.rerunFailed === 'function';
      if ((before === e.head || untouched || spent) && !ownFault && !db.entrySeq(key)) {
        await (adapters.githubFor?.(ticket) ?? adapters.github).rerunFailed(e.pr);
        db.addEntry({ ticket: ticket.id, kind: 'finding', key, body: { rerun: e.pr, before, after: e.head } });
        db.setStep(run, sid, 'waiting', { ...(check.wake ? { wake: check.wake, said: { pr: e.pr, on: 'checks' } } : {}), until: event(check.wake) });
        return { state: 'waiting', step: sid };
      }
    }
    // A pull request closed without merging (by hand, or by a stray sweep) is no question and no engine fault: the build runs again
    // on its branch and the push opens a new pull request, up to the step's redo rounds. Once they are spent, pr-closed stops the run.
    if (e?.closed && step.onConflict) {
      const r = redo(db, { run, runbook, ticket, step, sid, scope, to: step.onConflict, text: `The pull request of this run was closed without merging, so its work did not land. Check that the branch still holds the work the ticket asks for, fix what is missing, commit and push it: the engine opens a new pull request. This is your work, never a question to the owner. ${String(e.message ?? e)}` });
      if (r) return r;
    }
    // A conflict is routine build work, never the owner's (OSS-3451): it has its own CONFLICT_ROUNDS resolve rounds, apart from
    // the check redos, so a run that spent its check redos still resolves a conflict with main.
    if ((e?.conflict || e?.checksFailed) && step.onConflict) {
      // A conflict with main is settled by a merge of origin/main into the branch: a plain push, so the build runs on any machine
      // (the job service on the other machines refuses a force push). A repository that allows rebase merges alone gets the same text:
      // the engine makes the one commit of the merged branch itself before the merge (own-commit above).
      const r = redo(db, { run, runbook, ticket, step, sid, scope, to: step.onConflict, head: e.head, conflict: !!e.conflict, rewrites: (!e.conflict && SCAN_REFUSED.test(String(e.failedLog ?? ''))),
        // The checks text names the failing tests when the logs showed them. A fix round runs those and the tests of the
        // files it changes, never the full suite: on a developer machine the local full run was a main source of heat, and
        // the required CI check runs the whole suite on the push (owner, 2026-12-07; supersedes the full-suite rule of 2026-12-10).
        text: e.conflict
          ? `The pull request conflicts with main: other pull requests merged while this one ran. ${MERGE_TEXT} and resolve each conflict so both sides keep their intent: read the ticket of the pull request that changed the other side. ${SCOPED_TESTS} Fix what fails before you commit. A conflict is your work, never a question to the owner. Only when the two tickets want opposite behavior, end blocked with one question that names both tickets and the choice in plain words. ${String(e.message ?? e)}`
          : `The pull request's checks failed. ${(e.failedTests ?? []).length ? `These tests failed in CI: ${e.failedTests.map(t => `"${t.name}"${t.file ? ` (${t.file})` : ''}`).join('; ')}. ` : ''}CI tests this branch together with the newest main, so a test that main changed can fail there and pass on a branch that lacks main: ${MERGE_TEXT} before you read the failing logs, and fix the cause in the merged tree. Run the failing tests first, by path. ${SCOPED_TESTS} Do not report done while one of them fails. Commit when they pass. ${SCAN_REFUSED.test(String(e.failedLog ?? '')) ? `${SCAN_SQUASH} ` : ''}${FORMAT_FAILED.test(String(e.failedLog ?? '')) ? `${FORMAT_TEXT} ` : ''}${String(e.message ?? e)}${e.failedLog ? `\nThe failing log, the last lines of each failed job:\n${e.failedLog}` : ''}` });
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
  const { files = [], attachments: kept = [], lost = [], withdrawn, page: pageAsked = null, ...q } = e.question;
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
  // A question needs a recommendation and its evidence (ask refuses a bare one). A blocked agent without them gets
  // one retry that says what is missing; a second bare question fails the step with that reason.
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
  if (acts.length && refuse(`ask-engine-act:${at}`, askEngineAct(q.text, acts), { rewrites: true })) { stayHere(db, run, REWRITE_WHY); return AGAIN; }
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
  // A design run puts a look to the owner only after its method ran: the brief, the reference board and a passed review of exactly
  // these pictures (src/design-gate.mjs). The engine holds the gate; the refusal names what is missing. A picture changed after
  // the review has another hash, so the question is refused until a new review. The ask goes back twice; then the step fails.
  if (step.kind === 'agent' && isDesign(runbook) && aboutLook({ ...q, choices: shown })) {
    const names = new Map(attachments.map(a => [a.hash, a.name]));
    const missing = designFaults(outputs, hashesOf(byHash), names);
    if (missing.length) {
      const sent = db.entries(ticket.id, 'instruction').filter(x => x.key?.startsWith(`ask-design:${at}:`)).length;
      if (sent < 2 && refuse(`ask-design:${at}:${sent}`, ASK_DESIGN(missing, q.text))) return AGAIN;
      return failStep(db, run, sid, Object.assign(new Error(`the design question was refused: ${missing.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
    }
    q.body = [q.body, stepsLine(outputs, runbook)].filter(Boolean).join('\n');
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
  const long = step.kind === 'agent' ? [...titleFaults(q.text), ...readingFaults(q)] : [];
  if (long.length && refuse(`ask-title:${at}`, `${ASK_TITLE(long)} Your question was: ${q.text.slice(0, 1500)}`)) return AGAIN;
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
  const round = await raise(db, ticket.id, { need: { kind: 'step', step: sid }, ...(step.kind === 'agent' ? titled(q) : q), attachments, ...(kept_page ? { page: kept_page } : {}), ...(bk ? { cause: bk } : {}) }, adapters, rules);
  if (cause) db.kv(causeKey(ticket.id, round), cause);
  db.setStep(run, sid, 'waiting', { asked: round, question: e.question.text, error: String(e.message ?? e), ...(bk?.kind === 'browser' ? { browser: bk.key } : {}), until: question(ticket.id, round) });
  return { state: 'waiting', step: sid, asked: round };
}

// The look a build asked for while its branch held commits (lookAfter on its step's output) comes once the run has merged them: the
// build step waits for it, and the steps after it run again from the look. A look that finds it right ends done with no commit, so
// nothing is pushed; one that finds a fault commits a fix, and that goes out as a second change on the same ticket and run.
function lookAfterMerge(db, { run, runbook, ticket, outputs }) {
  const step = runbook.steps.find(s => s.kind === 'agent' && outputs[s.id]?.lookAfter);
  if (!step) return null;
  const { lookIn, reason, n, thing } = outputs[step.id].lookAfter, sid = `${runbook.id}/${step.id}`;
  // Only time must pass and the line's proof reads the number: the merge ends the ticket, no look is set.
  if (timeOnly(db, db.ticket(ticket.id) ?? ticket, { thing })) return null;
  const l = { n, reason, merged: true }, ms = lookMs(lookIn, n);
  db.tx(() => {
    for (const s of runbook.steps.slice(runbook.steps.indexOf(step))) db.setStep(run, `${runbook.id}/${s.id}`, 'redo'); // a done step moves only to redo
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `looks-again:${run}:${sid}:${n}`, body: { text: `The change is merged. Looks again in ${Math.round(ms / 60_000)} minutes${reason ? `: ${reason}` : ''}. It holds no slot while it waits.` } });
    db.setStep(run, sid, 'waiting', { look: l, ...(thing ? { thing } : {}), until: lookUntil(db, ms) });
  });
  return { state: 'waiting', step: sid, look: l };
}

// The agent session of a step's last answer in this run, as an instruction's `session` field: the send-back resumes it.

function sessionOf(db, ticket, run, step) {
  const session = db.entries(ticket, 'proof').findLast(x => x.key.startsWith(`proof:${run}:${step}:`))?.body?.sessionId;
  return typeof session === 'string' && session ? { session } : {};
}


// An outage (the network or the service is down) and a rate limit or a reset time the error names are no count: the step
// keeps waiting, with the capped back-off, until it ends.
const charged = e => !(isServerFault(e) || isRateFault(e) || e?.rateLimited || e?.retryAt || e?.mainRed || e?.notGreen); // a merge held for a red main or for its own checks is a wait, never a spent try

function transientLeft(prior, policy = {}, e) {
  return !charged(e) || (prior?.state === 'waiting' ? prior.output?.tries ?? 0 : 0) < (policy.transientTries ?? DEFAULT_POLICY.transientTries) - 1;
}

// A merge the adapter refused for its own checks (notGreen) or a red main (mainRed) waits like a merge wait: the engine's look wakes it
// (src/controller.mjs mergeLookTick). Null when this is no such refusal, or the record of main holds no red to end: then it is retried.
async function holdMerge(db, { run, sid, ticket, e, adapters }) {
  const pr = (e?.notGreen || e?.mainRed) && db.pr(run);
  if (!pr) return null;
  const hub = adapters.githubFor?.(ticket, run) ?? adapters.github;
  if (e.mainRed) await adapters.lookMain?.(hub);
  const red = e.mainRed ? redWhy(db, hub?.slug) : null;
  if (e.mainRed && !red) return null;
  // A refusal for checks can pass with no change of the pull request (a run not started yet): tried again, later each time.
  const at = (!red && laterAt(db, `notgreen:${run}:${e.head ?? pr}`)) || null;
  const wake = ['pr.merged', 'check.finished'];
  db.setStep(run, sid, 'waiting', { wake, said: { pr, on: red ? 'main' : 'checks', why: red ?? String(e.message ?? e) }, until: event(wake, { at }) });
  return { state: 'waiting', step: sid };
}

// The step waits out a short fault: the controller resumes the run once retryAt has passed. `faults` grows the back-off
// with every fault in a row; `tries` counts only the faults that are no outage. A try that ends in "the other machine lacks" is no fault of the step.
export function holdTransient(db, { run, sid, prior, e, policy = {} }) {
  const was = prior?.state === 'waiting' ? prior.output ?? {} : {};
  const faults = (was.faults ?? was.tries ?? 0) + (e?.lacks ? 0 : 1), tries = (was.tries ?? 0) + (charged(e) ? 1 : 0);
  const retryAt = heldAt(e, `${run}:${sid}`) ?? db.now() + backoff(faults, policy.stepBackoff, policy.stepBackoffMax);
  if (e?.browserDown) fault(db, 'browser', e); // the signed-in browser did not start: an alarm and a retry, never a question to the owner
  db.setStep(run, sid, 'waiting', { retryAt, tries, faults, kind: 'transient', error: String(e?.message ?? e), ...(e?.claudeAuth && { auth: true }), ...(e?.claudeCredit && { credit: true }), ...(e?.remote && { remote: true }), ...(isTrackerLimit(e) && { tracker: true }), ...(e?.mainRed && { mainRed: true }), ...(e?.notGreen && { notGreen: true }), ...(isAgentTimeout(e) && { agentTimeout: true }), until: time(retryAt) });
  return { state: 'waiting', step: sid, retryAt, kind: 'transient' };
}

// The resolve rounds a pull request that conflicts with main gets in a run (merge or rebase main, resolve, checks, push) before the
// break is diagnosed (src/diagnose.mjs): never a question to the owner by itself.
export const CONFLICT_ROUNDS = 3;
// How often a conflict that outlives its rounds and its diagnosed send-back is held and given fresh rounds before an engine fix is filed.
export const CONFLICT_HOLDS = 3;
// A conflict whose rounds keep pushing a new head is main moving faster than the build resolves, not a build that cannot resolve it
// (OSS-4724): it is held on up to this many times while each round moved the head.
export const CONFLICT_HOLDS_MOVING = 12;
// True when the last two conflict rounds of the step found the branch at different heads: the build pushed in between.
function movingConflict(db, ticket, run, sid) {
  const heads = db.entries(ticket, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`) && x.body?.conflict && x.body.head).map(x => x.body.head);
  return heads.length >= 2 && heads.at(-1) !== heads.at(-2);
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
// rewrites: the instruction makes the build rewrite its branch (a rebase on main, one commit on top of main, an amend or squash of
// a commit the outbound screen refused: src/questions.mjs cleared), which needs a force
// push. A run placed on the other machine stays here from then on (adapters/agent/cells.mjs stayHere): the job service there refuses
// every force push, so the step could never end there (live, 2026-12-22: four tries of one build, each a whole job lost). The
// instruction keeps the mark, so a new run that takes it is placed here too (src/place.mjs rewriteDue).
function redo(db, { run, runbook, ticket, step, sid, scope = '', to, text, head, owner, fault = null, conflict = false, rewrites = false }) {
  const target = runbook.steps.findIndex(s => s.id === to);
  const made = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`));
  const redos = made.length;
  // The count starts again after the owner's last "Try again" (a key with :retry:), which is no redo of its own. Conflict rounds
  // and the other redos are counted apart: CONFLICT_ROUNDS for one, maxRedo for the other.
  const since = made.slice(made.findLastIndex(x => x.key.includes(':retry:')) + 1).filter(x => !!x.body?.conflict === conflict);
  const max = conflict ? CONFLICT_ROUNDS : step.maxRedo ?? 2, same = fault ? since.filter(x => (x.body?.fault ?? null) === null || x.body.fault === fault).length : since.length;
  if (target < 0 || (owner ? db.entrySeq(owner) : same >= max || since.length >= max * 3)) return null;
  // The instruction and every step reset are one transaction: a cut part-way (a lost claim, SQLITE_BUSY, a crash)
  // leaves no redo at all, never a reset agent step with the push and pull request steps still done.
  db.tx(() => {
    db.addEntry({ ticket: ticket.id, kind: 'instruction', key: owner ?? `redo:${run}:${sid}:${redos + 1}`, body: { text, ...(head ? { head } : {}), ...(conflict ? { conflict } : {}), ...(rewrites ? { rewrites } : {}), ...(rewrites && conflict ? { rebase: true } : {}), ...(fault ? { fault, ...sessionOf(db, ticket.id, run, to) } : {}) } });
    for (const s of runbook.steps.slice(target)) db.setStep(run, `${scope}${runbook.id}/${s.id}`, 'redo');
    if (rewrites) stayHere(db, run, REWRITE_WHY);
  });
  return { state: 'waiting', step: sid, redo: to };
}

// What a build sent back for a branch GitHub cannot rebase does: the same change as one commit on top of the newest main.
const ONE_COMMIT = 'Make this branch one commit on top of the newest main with the same change, and push it: git fetch origin; merge origin/main into the branch and resolve any conflict so both sides keep their intent; then git reset --soft origin/main, make one commit, and git push --force-with-lease. Never merge main into the branch after that.';

// The engine acts on a diagnosed cause: a known fix (a conflicting branch is rebased by the build, once a run) sends the run back to
// its build with the cause named; an engine cause, and a known fix that did not hold, files a fix ticket that the ticket waits on.
// Null when it cannot act (an owner's cause, no tracker or no outcome to file in): the caller asks him.
async function actOn(db, { ticket, run, sid, error, runbook, found, failed }, adapters, rules) {
  if (found.where === 'owner') return null;
  if (found.where === 'verdict') return holdFailure(db, { ticket, run, sid, error, failed }, found.cause, db, adapters);
  if (found.where === 'archived') return holdArchived(db, { ticket, run, sid, error });
  if (found.where === 'rebase') {
    const step = runbook.steps.find(s => `${runbook.id}/${s.id}` === sid);
    const to = step && (step.onConflict ?? runbook.steps.slice(0, runbook.steps.indexOf(step)).findLast(x => x.kind === 'agent')?.id);
    // A conflict is settled by a merge of main on any machine, as the onConflict path does, also where only rebase merges are allowed.
    const noRebase = found.kind === 'no-rebase';
    const back = to && redo(db, { run, runbook, ticket: db.ticket(ticket), step, sid, to, conflict: !noRebase, rewrites: noRebase, owner: noRebase ? (found.owner ?? noRebaseKey(run)) : `diagnosed:${run}:${sid}:${found.kind}`,
      text: noRebase ? `The step "${step.id}" broke. Cause: ${found.cause}. ${ONE_COMMIT} ${SCOPED_TESTS} Fix what fails before you push.`
        : `The step "${step.id}" broke. Cause: ${found.cause}. ${MERGE_TEXT} and resolve the conflicts. ${SCOPED_TESTS} Fix what fails before you commit.` });
    if (back) { recordHandled(db, { ticket, sid }, 'send-back', { run }); return back; }
    if (found.kind === 'no-rebase') return null; // no build to send it to: the owner is asked, with the cause
    // A pull request that still conflicts after the send-back is no engine fault: main moved on while the build resolved. The step is
    // held for a growing wait and gets fresh resolve rounds, CONFLICT_HOLDS times, before it files a fix (OSS-4702, pull request 855).
    if (found.kind === 'update-conflict' && /^merge conflict on pull request \d+/i.test(String(error ?? '')) && step && to && (() => { const held = handledSince(db, ticket, sid, 'conflict-hold').length; return held < CONFLICT_HOLDS || (held < CONFLICT_HOLDS_MOVING && movingConflict(db, ticket, run, sid)); })()) {
      const n = recordHandled(db, { ticket, sid }, 'conflict-hold', { run });
      const retryAt = db.now() + backoff(n);
      db.addEntry({ ticket, kind: 'instruction', key: `redo:${run}:${sid}:retry:conflict${n}`, body: { text: `Main moved on while the branch was resolved, and the pull request conflicts again. ${MERGE_TEXT} and resolve the conflicts. ${SCOPED_TESTS} Fix what fails before you commit.`, conflict: true } });
      db.setStep(run, sid, 'waiting', { retryAt, kind: 'retry', retry: n, error: String(error ?? ''), until: time(retryAt) });
      return { state: 'waiting', step: sid, retryAt, kind: 'retry' };
    }
    // A branch that still does not build on main after the send-back is main moving on while the build merged: it is sent back with fresh
    // rounds, CONFLICT_HOLDS times, each after a growing wait, before an engine fix is filed (OSS-4943, run record of OSS-4927).
    if (found.kind === 'not-on-main' && to) {
      const held = handledSince(db, ticket, sid, 'not-on-main-hold').length;
      if (held < CONFLICT_HOLDS) {
        const n = recordHandled(db, { ticket, sid }, 'not-on-main-hold', { run });
        const again = redo(db, { run, runbook, ticket: db.ticket(ticket), step, sid, to, conflict: true, owner: `diagnosed:${run}:${sid}:not-on-main:${n}`,
          text: `The step "${step.id}" broke again: main moved on while the branch was brought up to date. Fetch origin first. ${MERGE_TEXT} and resolve the conflicts, then push at once. ${SCOPED_TESTS} Fix what fails before you commit.` });
        if (again) return again;
      }
    }
    found ={ ...found, where: 'engine', cause: `${found.cause}. The build was sent back once to rebase, and the branch still conflicts.` };
  }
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

// Move a run that is still live to its end state, and its ticket's stage with it in one transaction. Only a cancel ends as cancelled:
// any other move applies to a running run in the same statement, so a cancel that lands after the last check is never turned back.
export function finishRun(db, id, state) {
  const keepOpen = state === 'done' && db.runSteps(id).some(s => s.output?.keepOpen === true);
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
    res = await runJob(db, { run: runId, runbook, ticket, runbooks: runbook.children ?? engine.runbooks, code: engine.code, waits: engine.waits, adapters: engine.adapters?.tracker ? { ...engine.adapters, tracker: engine.adapters.tracker.forDb?.(db) ?? engine.adapters.tracker } : engine.adapters, rules: engine.rules, policy: engine.policy, shouldStop: () => cancelled || lost || stopping() });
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
  // A proof check that failed asks no one (src/proof-read.mjs): its run ends failed, and the next check reads the proofs again.
  if (res.state === 'failed' && run.job === PROOF_JOB && !cancelled && !lost) res = { ...res, dropped: true };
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
      if (!found && at.shape && !ownerClass(at.class) && sameFails(db, ticket.id, sid, at.error) >= SAME_SHAPE_FAILS) found = { where: 'engine', kind: 'repeated-shape', cause: `The step ended with the same fault ${SAME_SHAPE_FAILS} times: ${String(at.error ?? '').slice(0, 300)}` };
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
    // children or the answer. The derived stage reads that.
    finishRun(db, runId, 'done');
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
  if (['done', 'failed', 'cancelled'].includes(res.state)) {
    try {
      // What the save of this stop did is kept for the sweep, whose own call finds the folder gone and would otherwise record an empty save.
      const saved = await engine.adapters?.agent?.finish?.({ run: runId, done: res.state === 'done', ticket });
      if (saved && res.state !== 'done') db.kv(`finished:${runId}`, JSON.stringify(saved));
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
// folder name, so an agent that writes "outcome-factory-web" for the key "outcome-factory-app" still moves the ticket (2026-12-12).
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
