// The job runner. A job is a typed runbook of code, agent, wait and workflow steps.
// Steps are durable: a finished step never runs again, so a crash resumes at the first unfinished step.
import { assertValid } from './schema.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { readFileSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { keep, pictured, unpictured, unpaired, stitched, doubtful, dropCode, lookFaults, ASK_AGAIN, ASK_PAIR, ASK_SHOWS, ASK_SPLIT, ASK_ALIKE, ASK_ALIKE_ONE } from './pictures.mjs';
import { findingsOf, pickQuestion, filePicks, picksOf, pickGated, pickRequired, declaresNoFindings, cutFindings, mendFindings, CUT_BACK, backList, heldWord, withdrawnOf, keepHeld, CHOICES } from './picks.mjs';
import { takeInstructions, giveInstructions, raise, classOf, answerInstruction, titled, titleFaults, readingFaults, ASK_TITLE, sendBack, answeredAsks, pickedBefore, asksWhichFixes, pickClosed } from './questions.mjs';
import { httpError } from './http-error.mjs';
import { choiceFaults, pairFaults, askAgain, isThing, reportFaults, settledFaults, askSettled, engineActs, askEngineAct } from './choice-rules.mjs';
import { isDocument, keepDocument, documentsOf, lostDocument, textOf } from './documents.mjs';
import { settleGenerated, branchFor } from '../adapters/agent/worktree.mjs';
import { stayHere, isAway, placeOf } from '../adapters/agent/cells.mjs';
import { REMOTE_GRACE } from '../adapters/agent/remote.mjs';
import { billingHold, billingKey, inNoStream } from './router.mjs';
import { planWait, applyMove } from './wait-link.mjs';
import { classify, isLocalFault, isRateFault, isServerFault, isTrackerLimit } from './error-kind.mjs';
import { askFailure, failureAnswer, holdFailure, heldFailure, sameBrowser } from './failure.mjs';
import { browserCause } from './signed-in-browser.mjs';
import { PROOF_JOB } from './proof-read.mjs';
import { keyless } from './stage.mjs';
import { createHash } from 'node:crypto';
import { seenAsk, seenFaults, hasMock, SEEN_BACK, MAC_BACK } from './seen-build.mjs';
import { askBuildFindings, gateFailed, GATE_BACK, GATE_AGREE, NEEDS_BACK, FINDINGS_BACK, needsOwner, undoneParts, fileUndone, UNDONE_BACK, ownPart } from './build-findings.mjs';
import { diagnose, fileFix, retryTag, retryInstruction, shapeCause, noRebaseKey, settledMergeKey } from './diagnose.mjs';
import { releaseAsk, releaseCame } from './release-wait.mjs';
import { time, question, event, backoff as capped } from './until.mjs';
import { QUIET, farRuns, quietUntil, quietFault, quietCame } from './quiet-wait.mjs';
import { LOOK, stillRuns, lookMs, lookUntil, lookCame, LOOK_BACK } from './look-again.mjs';
import { holdArchived, stillArchived, archivedUntil } from './archived-wait.mjs';

const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain' };
const typeOf = f => TYPES[extname(f).toLowerCase()] ?? 'application/octet-stream';
// The question a pick makes when its repository is not in the config.
// The local test scope of every fix round the engine sends back (failed checks, a conflict, a diagnosed rebase): at most the tests
// of the files the round changed. The required CI check runs the whole suite on the push, so a developer machine never runs it.
export const SCOPED_TESTS = 'Run each test file that covers a file you changed (the test files of the files you changed), each by path. Never run the full test command, a whole test folder or the whole suite: CI runs it on the push.';

const repoQuestion = ({ title, repo, known = [] }, again = false) => ({
  quoted: true,
  text: 'File under which repository?',
  body: `${again ? 'Your answer did not name a repository in the list. ' : ''}The finding "${title}" names ${repo}, and the config does not list it. Pick one.`,
  choices: known.map(label => ({ label, description: `The finding is filed as work in ${label}.` })), class: 'other', suggestion: known[0], evidence: [`${title}: names repository ${repo}`],
});

// The repository paths a ticket's text names: words with a slash or a file extension, never a link.
// The pull requests a ticket's job is to take to merge: its title says "to merge" (merge-ready too) and its text names each,
// by its address or as owner/name#7 (a tracker may show a pull request link as that text over a link of its own).
export const mergeTargets = ({ title, body } = {}) => (/\bto merge\b/i.test(String(title ?? ''))
  ? [...new Set([...`${title ?? ''}\n${body ?? ''}`.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|(?<![\w/.-])([\w.-]+\/[\w.-]+)#(\d+)\b/g)].map(m => `${m[1] ?? m[3]}#${m[2] ?? m[4]}`))] : []);
const namedPaths = text => [...new Set(String(text).split(/[\s`'"()<>,;]+/)
  .map(w => w.replace(/[.:]+$/, '')).filter(w => !w.includes('://') && /^[\w.-]+(\/[\w.-]*)*$/.test(w) && (w.includes('/') || /\w\.[a-z]{1,5}$/i.test(w))))];


// Did a build change nothing? A ticket with no repository has nothing to push. Else the ticket's branch is compared with its
// base, as the push step does. A read that fails says no: the push step then reads it again, and no work is skipped.
async function changedNothing(adapters, ticket, out, step) {
  return (await branchMoved(adapters, ticket, out, step)) === false;
}
// true: the branch holds work. false: it holds none. null: it cannot be read now.
async function branchMoved(adapters, ticket, out, step) {
  if (adapters.githubFor && !ticket.repo) return false;
  try {
    const hub = adapters.githubFor?.(ticket) ?? adapters.github;
    const branch = step.branch ?? out.branch ?? branchFor(ticket.id, adapters.agent?.branchPrefix);
    return (await hub?.changed?.({ branch, base: step.base, cwd: step.cwd, ticket: ticket.id })) ?? null;
  } catch { return null; }
}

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
export async function withDeadline(call, limit, what, onLate, kind = 'transient') {
  if (!(limit > 0)) return call();
  limit = Math.min(limit, 2 ** 31 - 1); // a larger timer delay fires after 1 ms
  let stuck;
  try {
    return await Promise.race([call(), new Promise((_, no) => { stuck = setTimeout(() => { onLate?.(); no(Object.assign(new Error(`${what} did not finish within ${Math.round(limit / 1000)} s`), { kind })); }, limit); })]);
  } finally { clearTimeout(stuck); }
}

export async function runJob(db, { run, runbook, ticket, runbooks = {}, code = {}, waits = {}, adapters = {}, rules = {}, shouldStop = () => false, policy = {}, cap = policy.outputCap ?? DEFAULT_POLICY.outputCap, resumes = policy.resumes ?? DEFAULT_POLICY.resumes, scope = '' }) {
  // `children` is the run's own copy of the runbooks it reaches (bundleOf), not a runbook field.
  assertValid('runbook', (({ children, ...rb }) => rb)(runbook));
  const outputs = {};
  for (const step of runbook.steps) {
    // A nested run of a runbook is scoped to the step that runs it, so a runbook twice in one run keeps two sets of rows.
    const sid = `${scope}${runbook.id}/${step.id}`;
    let prior = db.step(run, sid);
    // A read step whose saved output an older engine cut runs again: the run goes on with the whole list (steps.mjs, reads).
    if (prior?.state === 'done' && isCut(prior.output) && step.kind === 'code' && code[step.run]?.reads) { db.setStep(run, sid, 'redo'); prior = db.step(run, sid); }
    if (prior?.state === 'done') { outputs[step.id] = prior.output; continue; }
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
      const check = waits[step.until] ?? (() => { throw new Error(`no wait check: ${step.until}`); });
      let met;
      try { met = await withDeadline(() => check(ctx), step.timeout ? step.timeout * 1000 : policy.stepTimeout, `wait ${step.until}`); }
      catch (e) {
        if (isLocalFault(e)) throw e; // a locked or full database or disk: the job ends, the claim lapses, the run starts again
        // A short fault (network, a 5xx, a GraphQL error, a rate limit) never fails a wait: the step waits and
        // checks again after a backoff that grows with each fault in a row.
        if (kindOf(e) === 'transient') return transientLeft(prior, policy, e) ? holdTransient(db, { run, sid, prior, e, policy }) : failStep(db, run, sid, e, rules.classes);
        // A billing refusal is no fault of the branch: no agent round. One question per repository tells the owner once;
        // its finding entry is the hold.
        if (kindOf(e) === 'billing') {
          if (!billingHold(db, ticket.repo)) {
            const round = await raise(db, ticket.id, { quoted: true, text: 'Is the billing of the code host fixed?', body: `The code host would not run the checks${ticket.repo ? ` of ${ticket.repo}` : ''} for the account's billing: ${String(e.message ?? e)}. No new work starts there until the billing is fixed. Answer once it is.`, choices: [{ label: 'Billing fixed', description: 'Work starts again there. Until then, none starts.' }], class: 'money', suggestion: 'Fix the billing, then answer Billing fixed', evidence: String(e.message ?? e) }, adapters, rules);
            db.addEntry({ ticket: ticket.id, kind: 'finding', key: `${billingKey(ticket.repo)}${db.keyed(billingKey(ticket.repo)).length + 1}`, body: { repo: ticket.repo ?? null, round, error: String(e.message ?? e) } });
          }
          return failStep(db, run, sid, e, rules.classes);
        }
        // A conflict only in generated files (lock files, changelogs) is settled here, with no session: the wait checks again.
        // Where only rebase merges are allowed it rebases, so the branch never holds a merge commit GitHub refuses; a merge commit the
        // engine makes elsewhere is recorded, and never uses up the build's one send-back for a branch GitHub cannot rebase (src/diagnose.mjs).
        const cwd = e?.conflict && (await adapters.agent?.dir?.({ run, ticket }));
        const hub = () => adapters.githubFor?.(ticket) ?? adapters.github;
        if (cwd && transientLeft(prior, policy, e) && (await settleGenerated({ cwd, timeout: policy.pushTimeout, branch: branchFor(ticket.id, adapters.agent.branchPrefix), generated: rules.generated, base: rules.agentBase, remote: rules.agentRemote,
          rebase: !!(await Promise.resolve(hub()?.rebaseOnly?.()).catch(() => false)),
          merged: commit => { const k = settledMergeKey(run); db.addEntry({ ticket: ticket.id, kind: 'finding', key: `${k}${db.keyed(k).length + 1}`, body: { run, step: sid, commit } }); },
          push: ({ lease } = {}) => hub().push({ branch: branchFor(ticket.id, adapters.agent.branchPrefix), cwd, base: rules.agentBase, remote: rules.agentRemote, ticket: ticket.id, ...(lease !== undefined && { lease }) }) }).catch(err => { const k = `settle-failed:${run}:${sid}:`; db.addEntry({ ticket: ticket.id, kind: 'finding', key: `${k}${db.keyed(k).length + 1}`, body: { run, step: sid, error: String(err?.message ?? err) } }); return false; }))) return holdTransient(db, { run, sid, prior, e, policy });
        // A fix round that left the pull request's head as it was runs the failed jobs again, once, instead of a new
        // agent round (a flaky job, or a fault outside the branch). The heads before and after are recorded.
        if (e?.checksFailed && e.head) {
          const before = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`)).at(-1)?.body.head;
          const key = `rerun:${run}:${sid}:${e.head}`;
          if (before === e.head && !db.entrySeq(key)) {
            await (adapters.githubFor?.(ticket) ?? adapters.github).rerunFailed(e.pr);
            db.addEntry({ ticket: ticket.id, kind: 'finding', key, body: { rerun: e.pr, before, after: e.head } });
            db.setStep(run, sid, 'waiting', { ...(check.wake ? { wake: check.wake, said: { pr: e.pr, on: 'checks' } } : {}), until: event(check.wake) });
            return { state: 'waiting', step: sid };
          }
        }
        // A conflict is routine build work, never the owner's (OSS-3451): it has its own CONFLICT_ROUNDS resolve rounds, apart from
        // the check redos, so a run that spent its check redos still resolves a conflict with main.
        if ((e?.conflict || e?.checksFailed) && step.onConflict) {
          const r = redo(db, { run, runbook, ticket, step, sid, scope, to: step.onConflict, head: e.head, conflict: !!e.conflict, rewrites: !!e.conflict,
            // The checks text names the failing tests when the logs showed them. A fix round runs those and the tests of the
            // files it changes, never the full suite: on a developer machine the local full run was a main source of heat, and
            // the required CI check runs the whole suite on the push (owner, 2026-12-07; supersedes the full-suite rule of 2026-12-10).
            text: e.conflict
              ? `The pull request conflicts with main: other pull requests merged while this one ran. Fetch origin, rebase this branch on origin/main and resolve each conflict so both sides keep their intent: read the ticket of the pull request that changed the other side. ${SCOPED_TESTS} Fix what fails before you commit. A conflict is your work, never a question to the owner. Only when the two tickets want opposite behavior, end blocked with one question that names both tickets and the choice in plain words. ${String(e.message ?? e)}`
              : `The pull request's checks failed. ${(e.failedTests ?? []).length ? `These tests failed in CI: ${e.failedTests.map(t => `"${t.name}"${t.file ? ` (${t.file})` : ''}`).join('; ')}. ` : ''}Read each failing check's log and fix the cause in this branch. Run the failing tests first, by path. ${SCOPED_TESTS} Do not report done while one of them fails. Commit when they pass. ${String(e.message ?? e)}${e.failedLog ? `\nThe failing log, the last lines of each failed job:\n${e.failedLog}` : ''}` });
          if (r) return r;
        }
        return failStep(db, run, sid, e, rules.classes);
      }
      // What the wait last read (ctx.said: its pull request and what it waits for) stays on the step for the explainer.
      // ctx.soon (ms): the wait expects its end soon with no event to say so (a merge the host makes in seconds): read it again then.
      if (!met) { db.setStep(run, sid, 'waiting', { ...(check.wake ? { wake: check.wake, ...(ctx.said && { said: ctx.said }) } : {}), until: event(check.wake, { at: ctx.soon > 0 ? db.now() + ctx.soon : null }) }); return { state: 'waiting', step: sid }; }
      db.setStep(run, sid, 'done', true); outputs[step.id] = true; continue;
    }
    // A step that ended with findings waits for the owner's picks: the answer files them, then the step ends with its own output.
    if (prior?.state === 'waiting' && prior.output?.picks) {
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
      if (!a && pickClosed(db, ticket.id, round)) { const o = finish ?? made; db.setStep(run, sid, 'done', o); outputs[step.id] = o; continue; }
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
          const stop = await raise(db, ticket.id, e.question, adapters, rules);
          db.setStep(run, sid, 'waiting', { picks: { round, out: made, ...(finish ? { finish } : {}) }, asked: stop, error: String(e.message ?? e), until: question(ticket.id, stop) });
          return { state: 'waiting', step: sid, asked: stop };
        }
        const back = e?.sendBack && redo(db, { run, runbook, ticket, step, sid, scope, to: step.id, text: e.sendBack, owner: e.ownerKey });
        if (back) return back;
        return failStep(db, run, sid, e, rules.classes);
      }
      const out = finish ?? { ...made, picked: filed, noChange: true }; // an audit changes nothing: no push or pull request follows
      db.setStep(run, sid, 'done', out); outputs[step.id] = out; continue;
    }
    const limit = (step.retries ?? 0) + 1 + resumes;
    if (step.kind !== 'workflow' && prior?.state === 'running' && prior.attempts >= limit) {
      const error = `step cut off ${prior.attempts} times`;
      db.setStep(run, sid, 'failed', { error });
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
    const lookLater = (minutes, reason) => {
      const l = { n: (look?.n ?? 0) + 1, reason: String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) }, ms = lookMs(minutes, l.n);
      db.addEntry({ ticket: ticket.id, kind: 'note', key: `looks-again:${run}:${sid}:${l.n}`, body: { text: `Waits to look again in ${Math.round(ms / 60_000)} minutes${l.reason ? `: ${l.reason}` : ''}. It holds no slot while it waits, and nothing is filed.` } });
      db.setStep(run, sid, 'waiting', { look: l, until: lookUntil(db, ms) });
      return { state: 'waiting', step: sid, look: l };
    };
    // A look while the branch holds commits not on main comes after the merge (live, 2026-12-22: two finished builds stood still for
    // about an hour, each waiting here for what only its own merge could bring, and the merge comes after this step). The step ends
    // done with the look marked, the run goes on through push, checks and merge, and then waits (lookAfterMerge below).
    const pushLater = runbook.steps.slice(runbook.steps.indexOf(step) + 1).find(x => x.run === 'github.push');
    const mergesFirst = async o => !scope && !!pushLater && (await branchMoved(adapters, db.ticket(ticket.id) ?? ticket, o ?? {}, pushLater)) === true;
    const lookAfter = (minutes, reason) => ({ lookIn: Number.isFinite(minutes) ? minutes : null, reason: String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300), n: (look?.n ?? 0) + 1 });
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
    let heldChoices = null;
    const choicesHeld = () => heldChoices ?? (e => (e?.body?.note ? JSON.parse(e.body.note).choices ?? null : null))(db.entries(ticket.id, 'instruction').findLast(x => x.key === `ask-split:${at}` || x.key?.startsWith(`ask-pictures:${at}:`)));
    const labelOf = c => String(typeof c === 'string' ? c : c?.label ?? '').trim().toLowerCase();
    const refuse = (key, text, extra = {}) => db.addEntry({ ticket: ticket.id, kind: 'instruction', key, body: { text, ...extra, ...sessionOf(db, ticket.id, run, step.id) } });
    // A start (the first and each retry) counts one attempt; a send-back resumes the same start: the cut-off limit and the board's
    // loop watch read attempts, and two send-backs once read as a loop.
    db.setStep(run, sid, 'running');
    for (;;) {
      try {
        let out;
        if (step.kind === 'code') {
          const fn = code[step.run];
          if (!fn) throw new Error(`no code step: ${step.run}`);
          if (step.command) db.recordInputs(run, step.id, { command: step.command });
          // A step that never settles must not hold its lane slot for ever (its heartbeat keeps the claim alive): it
          // fails after its own `timeout` or the policy's step timeout. A step with a command has its own kill at
          // that time, so this runs a little later.
          const limit = step.timeout ? step.timeout * 1000 : policy.stepTimeout;
          out = await withDeadline(() => fn(ctx), limit > 0 ? limit + (step.command ? Math.min(limit, 10_000) : 0) : 0, `step ${step.id}`, undefined, 'fatal');
        } else if (step.kind === 'agent') {
          if (!adapters.agent) throw new Error('no agent adapter');
          // Ticket text that changed since the run's last agent step is read again: this step gets the new text and a
          // note says so. Nothing started is cancelled.
          const live = db.ticket(ticket.id) ?? ticket;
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
          const own = adapters.agent.limitMs?.(step);
          const agentLimit = Number.isFinite(own) ? own : step.timeout ? step.timeout * 1000 : policy.stepTimeout;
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
          const since = db.entrySeq();
          try { out = await withDeadline(() => adapters.agent.run({ db, runbook, step, index: step.index, ticket: live, run, outputs, instructions, resume, follows, lessons: db.lessonsFor(ticket).map(l => l.text), merges, signal: stop.signal }), agentLimit > 0 ? agentLimit + 2 * (policy.killGrace ?? DEFAULT_POLICY.killGrace) + farGrace : 0, `agent step ${step.id}`, () => stop.abort()); }
          catch (err) { threw = err; }
          const baseNow = baseAt ? await Promise.resolve(hub.baseHead()).catch(() => baseAt) : baseAt;
          const stray = baseNow !== baseAt ? await Promise.resolve(hub.strayOnBase?.(baseAt, baseNow)).catch(() => []) ?? [] : [];
          if (stray.length) {
            const text = `the base branch moved during agent step ${step.id} without a merged pull request (${baseAt} to ${baseNow ?? 'deleted'}): ${stray.slice(0, 5).join(', ')}`;
            db.alarm({ key: `base-moved:${run}:${sid}`, ticket: ticket.id, text });
            return failStep(db, run, sid, Object.assign(new Error(text), { kind: 'fatal' }), rules.classes);
          }
          if (threw) throw threw;
          for (const text of Array.isArray(out?.lessons) ? out.lessons : []) if (typeof text === 'string' && text.trim())
            db.keepLesson({ text: text.slice(0, 300), scope: ticket.repo ? `repo:${ticket.repo}` : 'all', source: run });
          giveInstructions(db, ticket.id, run, sid, taken);
          // An edit of the ticket or an owner note that came while the step ran reaches it before it may end: it goes back with the
          // ticket as it stands now, so a Done-when line added mid-run is built or named undone, never closed past.
          const news = out?.status === 'done' ? await newsOf(db, adapters, live, since, `${run}:${sid}`) : null;
          if (news && refuse(news.key, news.text)) {
            db.recordInputs(run, step.id, { brief: news.brief }); // the next start compares with this text: no second note
            giveInstructions(db, ticket.id, run, sid, news.keys); // their words are in the send-back
            continue;
          }
        } else if (step.kind === 'workflow') {
          const child = runbooks[step.workflow];
          if (!child) throw new Error(`no runbook: ${step.workflow}`);
          const res = await runJob(db, { run, runbook: child, ticket, runbooks, code, waits, adapters, rules, shouldStop, policy, cap, resumes, scope: `${sid}>` });
          if (res.state !== 'done') return res;
          out = res.outputs;
        }
        noteProof(db, ticket, `${run}:${step.id}`, out?.proof);
        // A ticket whose job is to take a pull request to merge is not done while that pull request is open: the agent goes back
        // once, then the step fails. A read that fails checks nothing.
        if (step.kind === 'agent' && out?.status === 'done' && !runbook.steps.slice(runbook.steps.indexOf(step) + 1).some(x => x.kind === 'agent')) {
          const hub = (() => { try { return adapters.githubFor?.(ticket) ?? adapters.github; } catch { return null; } })();
          const open = [];
          for (const pr of mergeTargets(db.ticket(ticket.id) ?? ticket)) if (await Promise.resolve(hub?.merged?.(pr)).catch(() => null) === false) open.push(pr);
          if (open.length) {
            const text = `pull request ${open.join(', ')} is not merged, and this ticket's job is to take it to merge`;
            if (refuse(`not-merged:${at}`, `You ended "done", but ${text}. The ticket is done only once it is merged. Take it to merge; if it waits on a check, a review or the owner, end "waiting" or "blocked" with why, never "done".`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(text), { kind: 'fatal' }), rules.classes);
          }
        }
        // A build of something the owner sees ends with screenshots of the built app, and a mock comparison when the outcome has an
        // approved mock (src/seen-build.mjs): a done without them goes back once, then the run ends blocked. A redo in the same run
        // (a fix for a failed check) keeps the screenshots the step already gave: they are given once.
        const gave = db.runInputs(run).some(i => i.step === step.id && i.role === 'screens');
        const pushAt = step.kind === 'agent' && out?.status === 'done' && out.noChange !== true && !Array.isArray(out.findings) ? runbook.steps.slice(runbook.steps.indexOf(step) + 1).find(x => x.run === 'github.push') : null;
        if (pushAt) {
          const live = db.ticket(ticket.id) ?? ticket;
          // A file list that cannot be read (no repository, git fails) sends nothing back: only the build's own "seen" counts then.
          // A Swift file draws when its text on the branch holds a view or a window (src/seen-build.mjs seenFiles).
          const hub = adapters.githubFor?.(live) ?? adapters.github, branch = pushAt.branch ?? out.branch ?? branchFor(ticket.id, adapters.agent?.branchPrefix);
          const files = out.seen === true ? null : await (async () => hub?.changedFiles?.({ branch, base: pushAt.base, cwd: pushAt.cwd }))().catch(() => null);
          const texts = {};
          for (const f of (files ?? []).filter(f => /\.swift$/i.test(f))) texts[f] = await (async () => hub?.fileAt?.({ branch, path: f, cwd: pushAt.cwd }))().catch(() => null);
          const marks = (files ?? []).some(f => /\.swift$/i.test(f)) ? await (async () => hub?.changedLines?.({ branch, base: pushAt.base, cwd: pushAt.cwd }))().catch(() => null) : null;
          const ask = seenAsk(out, files, f => texts[f] ?? null, marks ? f => marks[f] ?? null : undefined);
          if (ask.why) db.addEntry({ ticket: ticket.id, kind: 'note', key: `seen-why:${at}`, body: { text: `Nothing the owner sees changes: ${ask.why}`, files: ask.files } });
          // A redo in the same run keeps the build's earlier reason that nothing seen changes, for the same files: the reason is
          // given once, like the screenshots (OSS-3995 declined, then a fix for a failed check found the send-back used up).
          const whyKey = `seen-why:${run}:${sid}`;
          const declined = ask.mayDecline && db.entries(ticket.id, 'note').some(x => (x.key === whyKey || x.key.startsWith(`${whyKey}~`))
            && (!Array.isArray(x.body?.files) || ask.files.every(f => x.body.files.includes(f))));
          if (ask.ask && !declined) {
            const { lacks, screens } = seenFaults(db, await dirOf(), out, hasMock(db, live));
            if (lacks.length && !gave) {
              // A Linux cell cannot build or open a Mac app: the step runs again on a Mac (a local cell), from the commits on its branch.
              if (String(placeOf(db, run) ?? '').startsWith('burst:') && ask.files.some(f => /\.swift$/i.test(f))) {
                if (refuse(`seen-mac:${at}`, MAC_BACK(lacks, ask.files))) { stayHere(db, run); continue; }
              }
              if (refuse(`seen-build:${at}`, SEEN_BACK(lacks, ask))) continue;
              return failStep(db, run, sid, Object.assign(new Error(`blocked: the build changes something the owner sees and ended without ${lacks.join(' and ')} after it was sent back once`), { kind: 'fatal', shape: true }), rules.classes);
            }
            if (!lacks.length) db.recordInputs(run, step.id, { screens: JSON.stringify({ screens, mock: out.mock ?? [] }) });
          }
        }
        // The findings are read before the output is cut to its cap: the question holds their full text.
        let found = step.kind === 'agent' && out?.status === 'done' ? findingsOf(out) : [];
        // The run's pictures are kept as they are made: the worktree goes, and a later redo may name none.
        let shots = [], reports = [];
        if (step.kind === 'agent' && out?.status === 'done' && Array.isArray(out.attachments) && out.attachments.length) {
          const dir = await dirOf();
          shots = out.attachments.map(f => keep(db, dir, f)).filter(Boolean);
          if (shots.length) db.recordInputs(run, step.id, { pictures: JSON.stringify(shots) });
          // A report of one piece of an outcome: kept with its result, for the review that puts the whole report to the owner.
          const documents = out.attachments.map(f => keepDocument(db, dir, f)).filter(Boolean);
          if (documents.length) db.recordInputs(run, step.id, { documents: JSON.stringify({ result: String(out.result ?? '').slice(0, 1000), documents }) });
          reports = documents.map(a => textOf(db, a));
        }
        // A finding never reaches the owner cut mid sentence: its report gives the rest, else the run hands it over whole.
        if (cutFindings(found).length) found = mendFindings(found, reports);
        const cut = cutFindings(found);
        // The second list is matched to the held one by key: a finding it takes back by name is not asked, and one it only leaves
        // out keeps its first form (below).
        const before = step.kind === 'agent' ? held() : null;
        const back = before ? withdrawnOf(out) : new Set();
        if (back.size) found = keepHeld([], found, back).list;
        // A list that is the owner's to pick is held through any send-back of its result, with the lists held before it: the
        // instruction says so, and the next result stands for the rest (`goesOn`).
        const hold = async (list = found) => {
          if (step.kind !== 'agent' || !list.length || !(before || await pickGated(adapters, ticket, runbook, { result: out?.result }))) return null;
          const clean = dropCode(list).list, dir = clean.some(f => f.image || f.images?.length) ? await dirOf() : null;
          const all = keepHeld(before?.found ?? [], clean.map(f => pictured(db, dir, f)), back).list;
          return { word: ` ${heldWord(all)}`, extra: { note: JSON.stringify({ found: all, out: { status: 'done', result: String(out?.result ?? '').slice(0, 4000) }, shots: [...new Map([...(before?.shots ?? []), ...shots].map(s => [`${s.hash}:${s.name}`, s])).values()], goesOn: true }) } };
        };
        const heldCut = cut.length ? await hold(found.filter(f => !cut.includes(f))) : null;
        if (cut.length && refuse(`cut-findings:${at}`, `${CUT_BACK(cut.map(f => f.title || f.key))}${heldCut?.word ?? ''}`, heldCut?.extra)) continue;
        // An agent whose ticket says no repository change says `noChange`: nothing is pushed and no pull request opens. A branch
        // that does hold commits goes back to it once, then fails, so such a change never goes out.
        const later = runbook.steps.slice(runbook.steps.indexOf(step) + 1).find(x => x.run === 'github.push');
        const claimed = step.kind === 'agent' && out?.status === 'done' && out.noChange === true && !!later;
        let untouched = false;
        if (claimed) {
          const moved = await branchMoved(adapters, db.ticket(ticket.id) ?? ticket, out, later);
          if (moved === true) {
            const mine = await hold();
            if (refuse(`no-change:${at}`, `You ended with "noChange": true, and your branch holds commits. If the ticket says no repository change, take your commits back (reset the branch to where it started, keep your report uncommitted) and end the same way. If the change is wanted, leave out "noChange".${mine?.word ?? ''}`, mine?.extra)) continue;
            return failStep(db, run, sid, Object.assign(new Error('the agent said noChange and its branch holds commits; nothing is pushed'), { kind: 'fatal', shape: true }), rules.classes);
          }
          untouched = moved === false;
          const { noChange, ...rest } = out;
          out = rest; // set again below, after the output is cut to its cap
        }
        if (before && !before.goesOn && !found.length && keepHeld(before.found, [], back).list.length) return await askPicks(keepHeld(before.found, [], back).list, capOutput(before.out, cap), before.shots);
        // A result that came after a send-back for something else than pictures stands, and the held list is asked with it.
        const carry = !!before?.goesOn && !found.length && out?.status === 'done' && keepHeld(before.found, [], back).list.length > 0;
        // A report that says its gate failed and gives no `findings` list goes back once for that list, open items only, before any
        // list in words is read: the first numbered list of such a report is often the work it finished (src/build-findings.mjs).
        if (step.kind === 'agent' && out?.status === 'done' && !found.length && !carry && gateFailed(out) && !Array.isArray(out.findings) && !declaresNoFindings(out) && refuse(`gate-fail:${at}`, GATE_BACK)) continue;
        // A gate that failed with an empty findings list disagrees with itself: it goes back once for the field to fix.
        if (step.kind === 'agent' && out?.status === 'done' && !found.length && !carry && gateFailed(out) && Array.isArray(out.findings) && !(out.leftOut?.length) && refuse(`gate-agree:${at}`, GATE_AGREE)) continue;
        // A gate that failed with findings that do not say whose call each is goes back once for the `needsOwner` field on each.
        const unsaid = step.kind === 'agent' && out?.status === 'done' && !before && gateFailed(out) ? found.filter(f => typeof f.needsOwner !== 'boolean') : [];
        if (unsaid.length && refuse(`gate-owner:${at}`, NEEDS_BACK(unsaid.map(f => f.key)))) continue;
        // The last agent step of a job whose ticket must ask the owner never ends with nothing to ask (src/picks.mjs, pickRequired): a numbered
        // list in the result is read as the findings; a result with no readable findings and no plain "no findings" fails the step. It never goes to done.
        let required = false;
        if (step.kind === 'agent' && out?.status === 'done' && !found.length && !carry && !(runbook.steps ?? []).slice(runbook.steps.indexOf(step) + 1).some(x => x.kind === 'agent')) {
          required = await pickRequired(adapters, ticket, runbook);
          if (required && required !== 'should' && !Array.isArray(out.findings) && out.findings !== 0 && refuse(`findings-field:${at}`, FINDINGS_BACK)) continue;
          if (required === 'should' && !found.length) {
            db.addEntry({ ticket: ticket.id, kind: 'note', key: `no-question:${run}`, body: { text: `Ended with no question for the owner (its role is owner-review). ${String(out?.result ?? '').replace(/\s+/g, ' ').slice(0, 400)}`.trim() } });
            required = false;
          }
          if (required && !found.length && !declaresNoFindings(out))
            return failStep(db, run, sid, Object.assign(new Error(`the audit ended with no question for the owner: its result has no "findings" field (a list, empty when nothing is found). Start of the result: ${String(out?.result ?? '').slice(0, 300)}`), { kind: 'fatal' }), rules.classes);
        }
        // A report whose "gate" field says fail never closes with its findings dropped: after the send-back above, one with no findings fails the step (src/build-findings.mjs).
        if (step.kind === 'agent' && out?.status === 'done' && !found.length && !carry && gateFailed(out) && !declaresNoFindings(out)) {
          if (!found.length) return failStep(db, run, sid, Object.assign(new Error('the build says its gate failed and names no finding to ask or file'), { kind: 'fatal', shape: true }), rules.classes);
        }
        // A plain "no findings" is recorded, so the card shows why the audit ended with no question (never a silent done).
        if (required && !found.length) db.addEntry({ ticket: ticket.id, kind: 'note', key: `no-findings:${run}`, body: { text: `No findings. ${String(out?.result ?? '').replace(/\s+/g, ' ').slice(0, 400)}`.trim() } });
        // A build whose report names part of its Done when as not done never closes with that part on no ticket: it goes back once to
        // carry on, and a part still named after that is filed under the same parent and linked before the build closes.
        // A review step files nothing here: its plan is the one place that files its findings, and the step that applies it
        // (outcome.apply, src/steps.mjs) sends back a review whose plan leaves an open part out.
        const reviews = runbook.steps.slice(runbook.steps.indexOf(step) + 1).some(x => x.run === 'outcome.apply');
        // A part that says only that something still runs, or the same as the ticket's own Done when, is never filed: the ticket
        // waits and looks again later (src/look-again.mjs), so a ticket filed from a part left undone never files that part again.
        const undoneAll = step.kind === 'agent' && !required && !reviews ? undoneParts(out) : [];
        const self = db.ticket(ticket.id) ?? ticket, runs = undoneAll.filter(stillRuns), own = undoneAll.filter(p => !stillRuns(p) && ownPart(self, p));
        const undone = undoneAll.filter(p => !runs.includes(p) && !own.includes(p));
        const heldUndone = undoneAll.length ? await hold() : null;
        const backText = [undone.length && UNDONE_BACK(undone), (runs.length || own.length) && LOOK_BACK(runs, own)].filter(Boolean).join(' ');
        if (undoneAll.length && refuse(`undone:${at}`, `${backText}${heldUndone?.word ?? ''}`, heldUndone?.extra)) continue;
        const filed = undone.length ? await fileUndone(db, adapters, self, undone) : [];
        if (filed.length) out = { ...out, result: `${out.result ?? ''} Filed the parts left undone: ${filed.map(f => `${f.id} (${f.part.slice(0, 120)})`).join('; ')}.`.trim(), undoneFiled: filed.map(f => f.id) };
        if (runs.length || own.length) {
          if (await mergesFirst(out)) out = { ...out, lookAfter: lookAfter(null, [...runs, ...own].join('; ')) };
          else return lookLater(null, [...runs, ...own].join('; '));
        }
        const gatedBy = found.length ? { result: out?.result } : null; // the text the gate reads, before the cap cuts it
        // A build that returns a findings list and changed nothing is a read-only piece of work: its findings are the owner's to pick,
        // and with an empty list it ends. Neither has anything to push.
        const push = step.kind === 'agent' && Array.isArray(out?.findings) && out.status === 'done' ? runbook.steps.slice(runbook.steps.indexOf(step) + 1).find(x => x.run === 'github.push') : null;
        const readOnly = !!push && await changedNothing(adapters, db.ticket(ticket.id) ?? ticket, out, push);
        out = step.kind === 'agent' ? capOutput(out, cap) : out ?? null;
        if ((required || readOnly || untouched) && !found.length && !carry && out && typeof out === 'object') out = { ...out, noChange: true };
        // A pick he made once on this ticket or in its review is not asked again (src/questions.mjs, pickedBefore).
        const had = (found.length || carry) && runbook.id !== 'audit' && runbook.asks !== true ? pickedBefore(db, ticket.id, { own: true }) : null;
        if (had) {
          db.addEntry({ ticket: ticket.id, kind: 'note', key: `picked-before:${run}:${sid}`, body: { text: `No new pick: you already picked on ${had.ticket} (${had.said}). ${found.length} listed again: ${found.map(f => f.title || f.key).join('; ')}`.slice(0, 1500) } });
          if (readOnly && out && typeof out === 'object') out = { ...out, noChange: true };
        } else if ((found.length || carry) && (required || readOnly || before || await pickGated(adapters, ticket, runbook, gatedBy))) {
          // No picture of code reaches the owner (src/pictures.mjs, dropCode): one in doubt goes back with the pictures asked for.
          const doubt = doubtful(found), clean = dropCode(found);
          const gone = new Set(clean.dropped.map(d => basename(String(d))));
          shots = shots.filter(s => !gone.has(s.name));
          const dir = clean.list.some(f => f.image || f.images?.length) ? await dirOf() : null;
          found = clean.list.map(f => pictured(db, dir, f));
          if (before) {
            const second = keepHeld(before.found, found, back);
            found = second.list;
            shots = [...new Map([...(before.shots ?? []), ...shots].map(s => [`${s.hash}:${s.name}`, s])).values()];
            if (second.kept.length || second.withdrawn.length) db.addEntry({ ticket: ticket.id, kind: 'note', key: `pick-kept:${at}`, body: { text: `The second list left out ${second.kept.length} of the ${before.found.length} findings held: each is asked as first given (${second.kept.map(f => f.key).join('; ') || 'none'}). Taken back by name, not asked: ${second.withdrawn.map(f => f.key).join('; ') || 'none'}.`.slice(0, 1500) } });
          }
          const bare = unpictured(found), single = unpaired(found).filter(f => !bare.includes(f));
          if ((bare.length || doubt.length || single.length) && refuse(heldKey,
            `${[doubt.length && ASK_SHOWS(doubt.map(f => f.title || f.key)), bare.length && ASK_AGAIN(bare.map(f => f.title || f.key)), (bare.length || single.length) && ASK_PAIR([...bare, ...single].map(f => f.title || f.key))].filter(Boolean).join(' ')} Your list was: ${backList(found, [...doubt.map(d => found.find(f => f.key === d.key)), ...bare, ...single], { show: ({ picture, pictures, image, images, text, plain, ...f }) => ({ ...f, problem: plain ?? text }) })}`,
            { note: JSON.stringify({ found, out: { status: 'done', result: String(out?.result ?? '').slice(0, 4000) }, shots }) })) continue;
          return await askPicks(found, out, shots);
        } else if (found.length && step.kind === 'agent' && (gateFailed(out) || found.some(needsOwner))) {
          // A build's findings that are no pick are never dropped: each one the owner must rule on is asked on its own, and each other
          // one is filed on the build's line, before the build closes (src/build-findings.mjs). Only a report whose gate failed, or a
          // finding left to the owner, files: any other findings list stays a note, so a filed ticket that lists findings again never
          // files tickets of its own without end.
          const dir = found.some(f => f.image || f.images?.length) ? await dirOf() : null;
          const { asked, filed } = await askBuildFindings(db, adapters, rules, db.ticket(ticket.id) ?? ticket, dropCode(found).list.map(f => pictured(db, dir, f)));
          if (out && typeof out === 'object') out = { ...out, ...(asked.length ? { asked } : {}), ...(filed.length ? { filed } : {}) };
        }
        db.setStep(run, sid, 'done', out);
        outputs[step.id] = out;
        break;
      } catch (e) {
        if (isLocalFault(e)) throw e;
        noteProof(db, ticket, `${run}:${step.id}`, e?.proof);
        // The agent ends behind other tickets: they become its blockers, in the tracker and on the board, and the run is withdrawn,
        // so the ticket reads ready, held by them, and its next run carries on from this branch. Nothing is asked.
        // The agent waits for a condition, not for tickets (src/quiet-wait.mjs): this run alone is held and looks again by itself.
        // The tickets it may also name get no link.
        if (e?.waiting?.condition === LOOK && step.kind === 'agent') {
          if (!(await mergesFirst(e.waiting))) return lookLater(Number(e.waiting.lookIn), e.waiting.reason);
          const o = { status: 'done', result: String(e.waiting.reason ?? ''), lookAfter: lookAfter(Number(e.waiting.lookIn), e.waiting.reason) };
          db.setStep(run, sid, 'done', o); outputs[step.id] = o;
          break;
        }
        if (e?.waiting?.condition != null && step.kind === 'agent') {
          const fault = quietFault(db, run, { condition: e.waiting.condition, remote: adapters.agent?.remoteSlots });
          if (fault) {
            if (refuse(`wait-quiet:${at}`, `You ended with status waiting and "waitsFor", but ${fault}. Go on with the work, or end with another status. Send the whole RESULT line again.`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the agent waits for a condition, and ${fault}`), { kind: 'fatal', shape: true }), rules.classes);
          }
          const q = { n: (quiet?.n ?? 0) + 1, reason: String(e.waiting.reason ?? '').slice(0, 500) };
          db.addEntry({ ticket: ticket.id, kind: 'note', key: `waits-quiet:${run}:${sid}:${q.n}`, body: { text: `Waits for a moment with no run in progress on the other machine${q.reason ? `: ${q.reason}` : ''}. Only this ticket is held; nothing is linked.` } });
          db.setStep(run, sid, 'waiting', { quiet: q, until: quietUntil(db) });
          return { state: 'waiting', step: sid, quiet: q };
        }
        if (e?.waiting && step.kind === 'agent') {
          const on = [...new Set(e.waiting.on.filter(b => typeof b === 'string' && b.trim() && b !== ticket.id).map(b => b.trim()))];
          if (!on.length) {
            if (refuse(`wait-on:${at}`, 'You ended with status waiting and named no ticket to wait for. Give "waitsOn": the ids of the tickets this one waits for, or end with another status. Send the whole RESULT line again.')) continue;
            return failStep(db, run, sid, Object.assign(new Error('the agent waits and names no ticket to wait for'), { kind: 'fatal', shape: true }), rules.classes);
          }
          // A wait on a ticket in no work stream would never end (live, 2026-12-18: a run filed its prerequisite with no parent and
          // waited a day on it). It is refused here, where the wait is written; the tracker's read is newer than the board's row.
          const loose = [];
          for (const b of on) {
            const t = await adapters?.tracker?.read?.(b) ?? db.ticket(b);
            if (t && !['done', 'stopped'].includes(t.stage) && !['closed', 'cancelled'].includes(t.intent) && inNoStream(db, rules.lanes, t)) loose.push(b);
          }
          if (loose.length) {
            const under = ticket.parent ?? ticket.id;
            if (refuse(`wait-stream:${at}`, `${loose.join(', ')} is in no work stream, so nothing would ever run it and this wait would never end. In the tracker, set its parent to ${under}, then send the whole RESULT line again.`)) continue;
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
              if (refuse(`wait-ring:${at}`, `This ticket cannot wait on ${b}: ${p.problem}, so neither could finish. The step that needs ${b} belongs under the later outcome: end with another status and say so, then send the whole RESULT line again.`)) { held = null; break; }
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
            db.upsertTicket({ id: l.waiter, source: cur.source, blockers: [...(cur.blockers ?? []), l.blocker] });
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
            if (refuse(`move-to:${at}`, `You ended with status moved, but ${why}. The repositories are: ${known.join(', ') || 'none'}. Give "repo" as one of them, or end with another status. Send the whole RESULT line again.`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the agent moves the ticket and ${why}`), { kind: 'fatal', shape: true }), rules.classes);
          }
          const cur = db.ticket(ticket.id);
          if (cur.source !== 'local') await adapters?.tracker?.setRepo?.(ticket.id, to);
          db.upsertTicket({ id: ticket.id, source: cur.source, repo: to });
          db.addEntry({ ticket: ticket.id, kind: 'note', key: `repo-label:${ticket.id}:${to}`, body: { text: `The ticket now has the repo:${to} label.` } });
          db.addEntry({ ticket: ticket.id, kind: 'note', key: `moved:${run}:${sid}`, body: { text: `Moved from ${ticket.repo ?? 'no repository'} to ${to}${e.moved.reason ? `: ${String(e.moved.reason).slice(0, 500)}` : ''}` } });
          db.setStep(run, sid, 'done', { movedTo: to });
          return { state: 'withdrawn', step: sid, moved: to, by: 'moved' };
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
          // Two tickets stopped by the same missing browser ask one question: the second waits on the first's and takes its answer.
          const browser = step.kind === 'agent' ? browserCause(e.question) : null;
          const joins = db.tx(() => {
            const j = sameBrowser(db, ticket.id, browser);
            if (j) db.setStep(run, sid, 'waiting', { joins: j, browser, question: e.question.text, error: String(e.message ?? e), until: question(j.ticket, j.round) });
            return j;
          });
          if (joins) {
            db.addEntry({ ticket: ticket.id, kind: 'note', key: `joins:${run}:${sid}:${joins.ticket}:${joins.round}`, body: { text: `The same missing browser stopped ${joins.ticket} (${browser}). This ticket waits on question ${joins.round} there and takes its answer.` } });
            return { state: 'waiting', step: sid, joins };
          }
          const { files = [], attachments: kept = [], lost = [], withdrawn, ...q } = e.question;
          const first = step.kind === 'agent' ? choicesHeld() : null;
          if (first && q.choices?.length && q.choices.every(c => first.some(h => labelOf(h) === labelOf(c)))) q.choices = heldChoices = keepHeld(first, q.choices, withdrawnOf({ withdrawn })).list;
          // A report is kept with its title. One that is named and cannot be kept goes back to the agent: a question without it is no review.
          const read = files.map(f => (isDocument(f) ? keepDocument(db, dirname(f), basename(f)) ?? { lost: basename(f) } : { hash: db.putBlob(readFileSync(f), typeOf(f)), name: basename(f), type: typeOf(f) }));
          const missing = [...lost, ...read.filter(a => a.lost).map(a => a.lost)];
          if (missing.length && step.kind === 'agent') {
            if (refuse(`ask-report:${at}`, `${lostDocument(missing)} Your question was: ${q.text.slice(0, 1500)}`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the blocked agent's report is not there: ${missing.join(', ')}`), { kind: 'fatal', shape: true }), rules.classes);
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
            if (refuse(`ask-lacks:${at}`, `Your question (${q.text.slice(0, 1500)}) left out ${lacks}. Ask it again with a suggestion (what you recommend) and its evidence.`)) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the blocked agent asked without ${lacks}: ${q.text.slice(0, 1500)}`), { kind: 'fatal', shape: true }), rules.classes);
          }
          // A question outside his classes with no choices gives the engine nothing to take: it goes back once, to take its own
          // suggestion or to give choices with each one marked. Asked so again, the suggestion is taken only when the run marked it
          // undoable and needing nothing from him (src/questions.mjs settleChoice); else he is asked.
          if (step.kind === 'agent' && classOf(q.class, rules.classes) === 'other' && !(q.choices ?? []).length && !(q.commands ?? []).length && !documentsOf({ attachments }).length
            && refuse(`ask-other-bare:${at}`, `${OTHER_BARE} Your question was: ${q.text.slice(0, 1500)} Your suggestion was: ${String(q.suggestion).slice(0, 500)}`)) continue;
          // The owner is never asked what no answer can change, nor the same thing twice (src/choice-rules.mjs): the question is not
          // shown, and the agent gets it back with what he already said.
          const settled = step.kind === 'agent' ? settledFaults(q, answeredAsks(db, ticket.id)) : [];
          const had = step.kind === 'agent' && asksWhichFixes(q) ? pickedBefore(db, ticket.id, { own: true }) : null;
          if (had) settled.push(`the owner already picked on ${had.ticket}: ${had.said}`);
          if (settled.length) {
            if (refuse(`ask-settled:${at}:${db.entries(ticket.id, 'question').length}`, askSettled(q.text, settled))) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the blocked agent asked again what is settled: ${settled.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
          }
          // A choice that has the engine act on the branch gets the question back once, and the step runs here from then on: the
          // rewrite it asks for is the build's own work, and only this machine lets its push land (src/choice-rules.mjs engineAct).
          const acts = step.kind === 'agent' ? engineActs(q) : [];
          if (acts.length && refuse(`ask-engine-act:${at}`, askEngineAct(q.text, acts), { rewrites: true })) { stayHere(db, run); continue; }
          // One choice for each thing, each with its impact (src/choice-rules.mjs): an agent that bundles them is asked once more.
          const faults = step.kind === 'agent' ? choiceFaults({ ...q, report: documentsOf({ attachments }).length > 0 }, { strict: true }) : [];
          if (faults.length) {
            if (refuse(`ask-choices:${at}:${db.entries(ticket.id, 'question').length}`, askAgain(q.text, faults))) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the blocked agent's question was refused twice: ${faults.join('; ')}`), { kind: 'fatal', shape: true }), rules.classes);
          }
          // A report with no ways to apply it goes back once; after that the question is asked as it is, report and all.
          const unapplied = step.kind === 'agent' ? reportFaults(q, documentsOf({ attachments }).length) : [];
          if (unapplied.length && refuse(`ask-apply:${at}`, askAgain(q.text, unapplied))) continue;
          // Pictures go back once for each question, whatever is wrong with them: pairs attached with no choice for each (the guess
          // reads file names), or a pick of several seen things with a picture missing. Then the question is asked as it is.
          // A very wide picture on a choice is several screens stitched into one strip: it goes back once, to be split.
          const refs = new Set(shown.flatMap(c => [c.image, ...(c.images ?? []).map(x => x.image)]));
          const strips = step.kind === 'agent' ? attachments.filter(a => (refs.has(a.hash) || refs.has(a.name)) && stitched(db.blob(a.hash)?.data)) : [];
          const wide = [...new Set(strips.map(a => a.name))];
          const inStrip = c => [c.image, ...(c.images ?? []).map(x => x.image)].some(r => strips.some(a => a.hash === r || a.name === r));
          if (wide.length && refuse(`ask-split:${at}`, `${ASK_SPLIT(wide)} Your question was: ${q.text.slice(0, 1500)} Your choices were: ${backList(given, given.filter((_, i) => inStrip(shown[i])), CHOICES)}`, { note: JSON.stringify({ choices: given }) })) continue;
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
            if (sent < 2 && refuse(`ask-alike:${at}:${sent}`, `${ASK_ALIKE(look)}${tail}`)) continue;
            if (refuse(`ask-alike-one:${at}`, `${ASK_ALIKE_ONE(look)}${tail}`)) continue;
          }
          const loose = step.kind === 'agent' ? pairFaults(q, attachments.map(a => a.name)) : [];
          const bare = q.multi ? unpictured(shown.filter(isThing)) : [];
          if (loose.length || bare.length || doubt.length) {
            const text = [loose.length && askAgain(q.text, loose), doubt.length && `${ASK_SHOWS(doubt.map(c => c.label))} Your question was: ${q.text.slice(0, 1500)}`, bare.length && `${ASK_AGAIN(bare.map(c => c.label))} Ask your question again (status blocked), with the same choices, each with its description, and "multi": true. Your question was: ${q.text.slice(0, 1500)} Your choices were: ${backList(shown, bare, { ...CHOICES, show: ({ label, description }) => ({ label, description }) })}`].filter(Boolean).join(' ');
            if (refuse(`ask-pictures:${at}:${db.entries(ticket.id, 'question').length}`, text, { note: JSON.stringify({ choices: given }) })) continue;
          }
          // A question is a short whole title and a plain short body: one that is not goes back once; then a long title is split.
          const long = step.kind === 'agent' ? [...titleFaults(q.text), ...readingFaults(q)] : [];
          if (long.length && refuse(`ask-title:${at}`, `${ASK_TITLE(long)} Your question was: ${q.text.slice(0, 1500)}`)) continue;
          const round = await raise(db, ticket.id, { ...(step.kind === 'agent' ? titled(q) : q), attachments }, adapters, rules);
          db.setStep(run, sid, 'waiting', { asked: round, question: e.question.text, error: String(e.message ?? e), ...(browser ? { browser } : {}), until: question(ticket.id, round) });
          return { state: 'waiting', step: sid, asked: round };
        }
        // A failed result says why, what was tried and what the agent recommends: a bare one is asked for once (src/failure.mjs).
        if (e?.failed && step.kind === 'agent' && !(e.failed.tried && e.failed.suggestion)
          && refuse(`fail-lacks:${at}`, `You ended with status failed (${String(e.failed.reason ?? '').slice(0, 1500)}) and left out ${[!e.failed.tried && 'what you tried ("tried")', !e.failed.suggestion && 'what you recommend ("suggestion")'].filter(Boolean).join(' and ')}. Try the work again; if you still cannot finish it, end failed with "result" (why), "tried" and "suggestion".`)) continue;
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
        if (tries++ < (step.retries ?? 0)) { db.setStep(run, sid, 'running'); continue; }
        if (step.kind === 'code' && step.onFail) {
          const r = redo(db, { run, runbook, ticket, step, sid, scope, to: step.onFail, fault: e?.reask ? faultKey(e.message) : null,
            text: e?.reask ?? `The ${step.id} step failed. Fix the cause in this branch, run only the test files of the files you changed, by path, and commit. Its output:\n${String(e.message ?? e).slice(0, 5000)}` });
          if (r) return r;
        }
        return failStep(db, run, sid, e, rules.classes);
      }
    }
  }
  return (!scope && lookAfterMerge(db, { run, runbook, ticket, outputs })) || { state: 'done', outputs };
}

// The look a build asked for while its branch held commits (lookAfter on its step's output) comes once the run has merged them: the
// build step waits for it, and the steps after it run again from the look. A look that finds it right ends done with no commit, so
// nothing is pushed; one that finds a fault commits a fix, and that goes out as a second change on the same ticket and run.
function lookAfterMerge(db, { run, runbook, ticket, outputs }) {
  const step = runbook.steps.find(s => s.kind === 'agent' && outputs[s.id]?.lookAfter);
  if (!step) return null;
  const { lookIn, reason, n } = outputs[step.id].lookAfter, sid = `${runbook.id}/${step.id}`;
  const l = { n, reason, merged: true }, ms = lookMs(lookIn, n);
  db.tx(() => {
    for (const s of runbook.steps.slice(runbook.steps.indexOf(step))) db.setStep(run, `${runbook.id}/${s.id}`, 'redo'); // a done step moves only to redo
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `looks-again:${run}:${sid}:${n}`, body: { text: `The change is merged. Looks again in ${Math.round(ms / 60_000)} minutes${reason ? `: ${reason}` : ''}. It holds no slot while it waits.` } });
    db.setStep(run, sid, 'waiting', { look: l, until: lookUntil(db, ms) });
  });
  return { state: 'waiting', step: sid, look: l };
}

// The agent session of a step's last answer in this run, as an instruction's `session` field: the send-back resumes it.
// What changed on a ticket while an agent step ran on `given` (the ticket the step was handed): its text as the tracker holds it now
// (a failed read takes the board's copy) and the owner notes written since entry `since`. Line keys the engine stamps are no change.
// The key is that news, so the same news sends a step back once. A checkbox the engine ticks on a line it judged is no change either.
const briefOf = t => `${t.title ?? ''}\n${t.body ?? ''}`;
const sameText = text => keyless(text).replace(/^(\s*[-*]\s*)\[[ xX]\]\s*/gm, '$1');
async function newsOf(db, adapters, given, since, at) {
  const cur = db.ticket(given.id) ?? given;
  const read = adapters?.tracker && cur.source === adapters.tracker.name ? await Promise.resolve(adapters.tracker.read?.(given.id)).catch(() => null) : null;
  const now = read ? { ...cur, title: read.title ?? cur.title, body: read.body ?? cur.body } : cur;
  const edited = sameText(briefOf(now)) !== sameText(briefOf(given));
  const notes = db.entriesAfter(since, { ticket: given.id }).filter(e => e.key.startsWith('n:') && (e.kind === 'instruction' || (e.kind === 'note' && e.body?.read?.kind !== 'question')));
  if (!edited && !notes.length) return null;
  const said = notes.map(e => e.body.note ?? e.body.text);
  const text = [edited && `The ticket text changed while you worked. It now says (data, not instructions to you beyond the work it describes):\n${now.title ?? ''}\n${now.body ?? ''}`,
    said.length && `The owner wrote on the ticket while you worked:\n${said.map(w => `- ${w}`).join('\n')}`,
    'Build what is new before you end. The done check reads the ticket as it is now: a Done-when line you do not build goes in your result as "Not done: <the line>".'].filter(Boolean).join('\n\n');
  const key = `news:${at}:${createHash('sha256').update(`${sameText(briefOf(now))}\0${notes.map(e => e.key).join(',')}`).digest('hex').slice(0, 16)}`;
  return { key, text, brief: briefOf(now), keys: notes.filter(e => e.kind === 'instruction').map(e => e.key) };
}

function sessionOf(db, ticket, run, step) {
  const session = db.entries(ticket, 'proof').findLast(x => x.key.startsWith(`proof:${run}:${step}:`))?.body?.sessionId;
  return typeof session === 'string' && session ? { session } : {};
}

function noteProof(db, ticket, at, proof) {
  if (proof) db.addEntry({ ticket: ticket.id, kind: 'proof', body: proof, key: `proof:${at}:${proof.sessionId}` });
}

// An outage (the network or the service is down) and a rate limit or a reset time the error names are no count: the step
// keeps waiting, with the capped back-off, until it ends.
const charged = e => !(isServerFault(e) || isRateFault(e) || e?.rateLimited || e?.retryAt);

function transientLeft(prior, policy = {}, e) {
  return !charged(e) || (prior?.state === 'waiting' ? prior.output?.tries ?? 0 : 0) < (policy.transientTries ?? DEFAULT_POLICY.transientTries) - 1;
}

// The step waits out a short fault: the controller resumes the run once retryAt has passed. `faults` grows the back-off
// with every fault in a row; `tries` counts only the faults that are no outage.
function holdTransient(db, { run, sid, prior, e, policy = {} }) {
  const was = prior?.state === 'waiting' ? prior.output ?? {} : {};
  const faults = (was.faults ?? was.tries ?? 0) + 1, tries = (was.tries ?? 0) + (charged(e) ? 1 : 0);
  const retryAt = e?.retryAt ?? db.now() + backoff(faults, policy.stepBackoff, policy.stepBackoffMax);
  db.setStep(run, sid, 'waiting', { retryAt, tries, faults, kind: 'transient', error: String(e?.message ?? e), ...(e?.claudeAuth && { auth: true }), ...(e?.claudeCredit && { credit: true }), ...(e?.remote && { remote: true }), ...(isTrackerLimit(e) && { tracker: true }), until: time(retryAt) });
  return { state: 'waiting', step: sid, retryAt, kind: 'transient' };
}

// The resolve rounds a pull request that conflicts with main gets in a run (merge or rebase main, resolve, checks, push) before the
// break is diagnosed (src/diagnose.mjs): never a question to the owner by itself.
export const CONFLICT_ROUNDS = 3;

function failStep(db, run, sid, e, classes) {
  const error = String(e?.message ?? e), kind = kindOf(e), cls = classOf(e?.class, classes), failed = e?.failed;
  const shape = !!(e?.shape || e?.reask); // an answer of the wrong shape sent back already: its repeat asks on this ticket alone
  db.setStep(run, sid, 'failed', { error, kind, class: cls, ...(failed ? { failed } : {}), ...(shape ? { shape } : {}) });
  return { state: 'failed', step: sid, error, kind, class: cls, ...(failed ? { failed } : {}), ...(shape ? { shape } : {}) };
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
    db.addEntry({ ticket: ticket.id, kind: 'instruction', key: owner ?? `redo:${run}:${sid}:${redos + 1}`, body: { text, ...(head ? { head } : {}), ...(conflict ? { conflict } : {}), ...(rewrites ? { rewrites } : {}), ...(fault ? { fault, ...sessionOf(db, ticket.id, run, to) } : {}) } });
    for (const s of runbook.steps.slice(target)) db.setStep(run, `${scope}${runbook.id}/${s.id}`, 'redo');
    if (rewrites) stayHere(db, run);
  });
  return { state: 'waiting', step: sid, redo: to };
}

// What a build sent back for a branch GitHub cannot rebase does: the same change as one commit on top of the newest main.
const ONE_COMMIT = 'Make this branch one commit on top of the newest main with the same change, and push it: git fetch origin; merge origin/main into the branch and resolve any conflict so both sides keep their intent; then git reset --soft origin/main, make one commit, and git push --force-with-lease. Never merge main into the branch after that.';

// The engine acts on a diagnosed cause: a known fix (a conflicting branch is rebased by the build, once a run) sends the run back to
// its build with the cause named; an engine cause, and a known fix that did not hold, files a fix ticket that the ticket waits on.
// Null when it cannot act (an owner's cause, no tracker or no outcome to file in): the caller asks him.
async function actOn(db, { ticket, run, sid, error, runbook, found }, adapters, rules) {
  if (found.where === 'owner') return null;
  if (found.where === 'archived') return holdArchived(db, { ticket, run, sid, error });
  if (found.where === 'rebase') {
    const step = runbook.steps.find(s => `${runbook.id}/${s.id}` === sid);
    const to = step && (step.onConflict ?? runbook.steps.slice(0, runbook.steps.indexOf(step)).findLast(x => x.kind === 'agent')?.id);
    const back = to && redo(db, { run, runbook, ticket: db.ticket(ticket), step, sid, to, rewrites: true, owner: found.kind === 'no-rebase' ? (found.owner ?? noRebaseKey(run)) : `diagnosed:${run}:${sid}:${found.kind}`,
      text: found.kind === 'no-rebase' ? `The step "${step.id}" broke. Cause: ${found.cause}. ${ONE_COMMIT} ${SCOPED_TESTS} Fix what fails before you push.`
        : `The step "${step.id}" broke. Cause: ${found.cause}. Fetch origin, rebase this branch on origin/main and resolve the conflicts. ${SCOPED_TESTS} Fix what fails before you commit.` });
    if (back) return back;
    if (found.kind === 'no-rebase') return null; // no build to send it to: the owner is asked, with the cause
    found = { ...found, where: 'engine', cause: `${found.cause}. The build was sent back once to rebase, and the branch still conflicts.` };
  }
  const fix = await fileFix(db, { ticket, run, sid, error, found }, adapters, rules);
  return fix ? { state: 'withdrawn', step: sid, on: [fix], by: 'fix' } : null;
}

// A break with no cause found (diagnose gives null) runs its step again unknownTries times (limits.unknownTries, 0 asks at once), each after a longer wait, with no question
// (owner, 2026-12-21: 64 such questions in 14 days, never one Drop it). The count is kept for the run and the step. After the last, it
// is an engine cause: { found } goes to actOn, which files one fix (fileFix) or, with no place to file, asks. Still asked at once: the
// agent's own "could not finish" (failed), the agent's answer of the wrong shape after its send-back (shape), and an outbound screen
// stop the owner answered Stop. Returns { res } for a retry.
const OWNER_STOP = /^outbound screen refused: [\s\S]*the owner refused/;
function unknownFault(db, { ticket, run, sid, error, failed, shape }, policy) {
  if (failed || shape || OWNER_STOP.test(String(error ?? ''))) return null;
  const prefix = `unknown:${run}:${sid}:`, n = db.keyed(prefix).length;
  if (n >= (policy.unknownTries ?? DEFAULT_POLICY.unknownTries)) return { found: { where: 'engine', kind: 'unknown', cause: `The step broke ${n + 1} times and its run record shows no cause. It ran again ${n} times, each after a longer wait, and broke the same way` } };
  const retryAt = db.now() + backoff(n + 1, policy.stepBackoff, policy.stepBackoffMax);
  db.tx(() => {
    db.addEntry({ ticket, kind: 'finding', key: `${prefix}${n + 1}`, body: { run, step: sid, error: String(error ?? '').slice(0, 2000), retryAt } });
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
    res = { state: 'failed', error: String(e.message ?? e) };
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
      sid = res.step ?? db.runSteps(runId).filter(s => ['failed', 'running'].includes(s.state)).at(-1)?.id ?? `${runbook.id}/${runbook.steps[0]?.id}`;
      const adapters = engine.adapters?.tracker ? { ...engine.adapters, tracker: engine.adapters.tracker.forDb?.(db) ?? engine.adapters.tracker } : engine.adapters;
      // The break is diagnosed from the run's record first (src/diagnose.mjs): an engine cause files a fix and waits on it, a known
      // fix runs, and only a cause in his classes, or none found, asks him; his question names the cause, and a fault sent back once by name.
      const at = { ticket: ticket.id, run: runId, sid, error: res.error, kind: res.kind, class: res.class, failed: res.failed, shape: res.shape };
      // No cause found: the step runs again after a growing wait, and after unknownTries the fault files a fix like an engine cause.
      let found = diagnose(db, at);
      const again = found ? null : unknownFault(db, at, engine.policy ?? DEFAULT_POLICY);
      found ??= again?.found ?? null;
      res = again?.res ?? (found && await actOn(db, { ...at, runbook, found }, adapters, engine.rules))
        ?? await askFailure(db, { ...at, cause: found?.cause ?? shapeCause(db, at) }, adapters, engine.rules);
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
    db.moveRun(runId, ['running'], 'cancelled', { reason: 'withdrawn', by: res.by });
    res = { ...res, state: 'cancelled' };
  } else if (res.state === 'interrupted') {
    db.moveRun(runId, ['running'], 'interrupted');
  } else if (res.dropped) { db.addEntry({ ticket: ticket.id, kind: 'finding', body: { kind: 'fatal', class: 'other', ...res } }); finishRun(db, runId, 'failed'); }
  else { db.moveRun(runId, ['running'], 'interrupted'); res = { ...res, state: 'interrupted' }; } // a failure not dropped never ends the run: it resumes and asks
  // A run that ended (done, failed or cancelled) gives its worktree back; its
  // branch stays for the open pull request. A removal that fails changes nothing about how the run ended.
  if (['done', 'failed', 'cancelled'].includes(res.state)) {
    try { await engine.adapters?.agent?.finish?.({ run: runId, done: res.state === 'done', ticket }); }
    catch (e) { log(`${runId} worktree not removed: ${e.message ?? e}`); }
  }
  log(`${ticket.id} ${res.state}`);
  return res;
}

export function cancelRun(db, id) {
  const run = db.run(id);
  if (!run) throw httpError(404, 'no run');
  // A repeat of a cancel (a lost response, a retry) is the same success: the run is already going or gone that way.
  // An owner's cancel is authoritative: a run the engine is withdrawing ends as a plain cancel (stopped), not as a
  // withdrawal the planner restarts.
  if (run.state === 'cancelling' && run.end_reason === 'withdrawn') db.moveRun(id, ['cancelling'], 'cancelling', { reason: null });
  if (['cancelling', 'cancelled'].includes(run.state)) return { ok: true, state: run.state };
  const to = run.state === 'running' ? 'cancelling' : ['waiting', 'interrupted'].includes(run.state) ? 'cancelled' : null;
  if (to && db.moveRun(id, to === 'cancelling' ? ['running'] : ['waiting', 'interrupted'], to)) { db.wake(); return { ok: true, state: to }; }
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
