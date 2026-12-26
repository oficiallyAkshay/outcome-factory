import { keepPage, PAGE_BACK, PAGE_BYTES, pageLack, PAGE_ASK } from './pages.mjs';
import { previewLack } from './preview.mjs';
import { resolve as resolvePath, join } from 'node:path';
import { oldHistoryLine } from './roots.mjs';
import { existsSync } from 'node:fs';
// The built-in code steps and wait checks that runbooks name. A config may add its own module of steps.
import { exec } from '../adapters/exec.mjs';
import { takenOutBack, raise, titled as split, titleFaults, readingFaults, ASK_TITLE, titleBody, ruling, sendBack, answeredAsks, pickedYes, reviewYes, approvedLook, pickedBefore, asksWhichFixes } from './questions.mjs';
import { askChildFindings, unaskedFindings, leftOutParts, OPEN_BACK, missingOf } from './build-findings.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { recordFault } from './fault-record.mjs';
import { raiseMergeStuck, clearMergeStuck } from './step-fails.mjs';
import { refuseCut } from './runner.mjs';
import { choiceFaults, askAgain, reportFaults, settledFaults, askSettled } from './choice-rules.mjs';
import { keep, isRef } from './pictures.mjs';
import { isDocument, keepDocument, textOf, lostDocument } from './documents.mjs';
import { budgetHold, budgetOver } from './actions-budget.mjs';
import { mergeTurn, releaseTurn, turnHolder, laterAt, pendingLater, raceKey, repairTurn, dropRepair } from './merge-turn.mjs';
import { groupTurn, GROUP_HOLD_MS, GROUP_LOOK_MS } from './merge-group.mjs';
import { NO_CHANGE, MERGE_LATER, BASE_MOVED } from '../adapters/github.mjs';
import { prLimitHold, prLimitSettle, rankOf } from './pr-limit.mjs';
import { fileChild, repoFrom } from './child.mjs';
import { fileTree, fixLineOf, filePicksUnder, addLines } from './outcome-file.mjs';
import { withKey, withAfterRow, withoutLine, stampKeys, doneWhenDetail, tracked, CLOSED_STAGE } from './stage.mjs';
import { coveredBy, linkLine, engineRepo } from './fixes.mjs';
import { ENGINE_LINE_TICKET, unservedLines } from './filing-check.mjs';
import { sealReview, pageTicket, pageFiles, pageFaults, PAGE_METHOD_BACK } from './design-gate.mjs';
import { SCREEN } from './seen-build.mjs';
import { screenLines, mockLines, hasMock } from './seen-build.mjs';
import { kindOf, noteGap, noteOf, stepsOf, mendSteps, OUTCOME } from '../scripts/pr-kind.mjs';
import { mendNote, mendTitle } from '../scripts/plain-note.mjs';
import { seenLineFaults, settleSeen, SEEN_LINE_BACK } from './seen-review.mjs';
import { ringOf } from './ring.mjs';
import { isRepair, redWhy } from './main-red.mjs';
import { planErrors, itemPlan, picksPlan, namePicksPlan, namesOf, picksTarget, picksHolder, pendingPicks, pickNeedKey, pickFiled, preferencesFor, filingContext, accountedKeys, usesCovers, coveredKeys, wholePlan, filedKeys, planLeaves, mergeFindings, ancestorsOf, rootOf } from './filing.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { recordPull } from './pull-record.mjs';
import { continuedPr } from './continue-pr.mjs';
import { finishedLines, gapLines, gapsOnly, GAPS } from './router.mjs';
import { ended } from './board-facts.mjs';
import { isFaultFix, watchFix, backToBuild, roundOf, endOf } from './fault-watch.mjs';
import { faultTestFault } from '../adapters/agent/result.mjs';
import { closeOutcome, capDecision, reviewRounds, lineReviewKey, tickMet, REVIEW_ROUNDS } from './outcomes.mjs';
import { reportData, saveAgentReport } from './report.mjs';
import { readDue, countProofs, PROOF_SENDS } from './proof-read.mjs';
import { explainRed } from './proof-why.mjs';
import { posthogLook } from './posthog-watch.mjs';
import { servedPage, pageLive } from './page-source.mjs';
import { proveLines, lineStates } from './proof-watch.mjs';
import { readAfterRow } from './after.mjs';
import { meets, valueOf, checkInOf, withEngine } from './proof-typed.mjs';
import { writeProofs } from './proof-write.mjs';
import { asksOwner, noPick } from './roles.mjs';
import { mergeBody, MERGE_ASK_BACK } from './merge-ask.mjs';
import { hubFor } from './pr-home.mjs';
import { shapeFaults, withoutEmpty, ownerAnswerFaults, ownerAnswers, judgedRows, recordFindings, applyWatchAnswer, nameFixOutcome, askFindings, fixMerged, releasedFixes, heldFixes, noteRan, readFixes, revertFixes, reportStillSeen, regroupOnce, putGroups, isWatchFix, lookKey, REVERT, WATCH_MORE, WATCH_STOP } from './watch.mjs';

const pullOf = (db, run) => db.pr(run) ?? (() => { throw new Error('no pull request opened in this run'); })();

// A step that reads an earlier step's output as a list or an object never reads a cut one as whole: it says which output is cut,
// in plain words (src/runner.mjs, refuseCut). A step marked `reads` gives the same output when it runs twice and sends nothing, so the runner runs it again
// when its saved output is cut (one an older engine saved), and the steps after it get the whole output.
const data = fn => ctx => (refuseCut(ctx.outputs, ctx.step?.id ?? 'that reads it'), fn(ctx));
const reads = fn => Object.assign(fn, { reads: true });
// No pull request is due: a step said so (NO_CHANGE), or an audit ended with its pick or with no findings (`noChange`: an audit changes nothing, so no push, no pull request, no title for the outbound screen to stop on).
const noPr = outputs => Object.values(outputs).some(v => v === NO_CHANGE || v?.noChange === true);

const PICTURE = /\.(?:png|jpe?g|gif|webp|svg)$/i; // a file that shows a look

// Work for the owner's look merges only after his yes (owner, 2026-12-09: a review ticket merged 13 page changes with no pick).
// What he approved is that yes, and it is not asked a second time (owner, 2026-12-19: "anythign approved is good to merge unless
// i ask specifically for another look").
async function ownerYes(db, run, ticket, outputs, n, adapters) {
  // A revert of a fix a watch still sees merges without his yes.
  if (ticket.roles?.includes(REVERT)) return;
  // A watch files a fix only after he ruled on it, so it merges, unless the fix ticket's own text asks him for a look.
  if (isWatchFix(db, ticket.id)) { if (!asksOwner(ticket)) return; }
  else if (!noPick(ticket, ticket.parent ? db.ticket(ticket.parent) : null) && !ticket.roles?.includes('owner-review')) return;
  const approval = `merge:${ticket.id}:${n}`;
  const q = db.entries(ticket.id, 'question').findLast(e => e.body?.approval === approval);
  // A no with words is work to do, not a stop (ruling): the run goes back with them, and the next change is asked about again.
  const r = ruling(db, ticket.id, q, ['Merge it']);
  if (r?.go) return;
  // A no he has answered past is spent: sending its words back after a later answer asked him the same pick again.
  const spent = r && !r.go && !r.sent && db.entries(ticket.id, 'answer').some(x => x.round > q.round);
  if (r?.stop && !spent) throw Object.assign(new Error('the owner did not approve the merge'), { kind: 'fatal' });
  if (r && !r.sent && !spent) throw sendBack(Object.assign(new Error('the owner sent the change back'), { kind: 'fatal' }), ticket.id, q.round, r, 'The merge is not approved. Change this branch and commit.');
  // The pictures: this run's, or the ones an earlier run of the ticket was asked with (a redo may name none).
  const mine = Object.values(outputs).flatMap(o => (Array.isArray(o?.attachments) ? o.attachments : [])).filter(f => PICTURE.test(String(f)));
  const note = async (key, text) => { if (db.addEntry({ ticket: ticket.id, kind: 'note', key, body: { text } })) try { await adapters.tracker?.comment?.(ticket.id, text, key); } catch {} };
  // With no picture of a new look the question is never asked, for any ticket (OSS-5837): the change merges on green and the ticket says why.
  if (!mine.length && !db.runsOf(ticket.id).some(r => db.runInputs(r.id).some(i => i.role === 'pictures'))) {
    await note(`no-look:${ticket.id}:${n}`, `No merge question: the change names no picture of a new look, so there is nothing for the owner to judge. Pull request ${n} merges when its checks pass.`);
    return;
  }
  const yes = pickedYes(db, run, ticket.id) ?? reviewYes(db, ticket.id);
  if (yes) {
    // The tracker post is a courtesy: a failed or screened one never holds the merge he asked for.
    await note(`pick-yes:${ticket.id}:${n}`, `No merge question: your pick on ${yes.ticket ? `${yes.ticket} ` : ''}question ${yes.round} (${yes.picked.join(', ')}) is your yes. Pull request ${n} merges.`);
    return;
  }
  // He approved what the ticket showed him: a go-ahead on a question for his look with pictures, and no new picture since.
  const seen = approvedLook(db, ticket.id);
  if (seen && !mine.some(f => !seen.pictures.includes(String(f).split('/').pop()))) {
    await note(`look-approved:${ticket.id}:${n}`, `No merge question: you approved the look on question ${seen.round} (${seen.picked}), and the change shows nothing new. Pull request ${n} merges.`);
    return;
  }
  const make = Object.values(outputs).find(o => o?.attachments?.length);
  const dir = make && (await adapters.agent?.dir?.({ run, ticket }));
  // A redo (a merge of main) may name no picture: the newest pictures any run of this ticket kept go with the question.
  const kept = make ? [] : db.runsOf(ticket.id).flatMap(r => db.runInputs(r.id)).filter(i => i.role === 'pictures').slice(-1).flatMap(i => JSON.parse(String(db.blob(i.hash).data)));
  const changed = await (async () => hubFor(adapters, ticket, run).files(n))().catch(() => []);
  const { body, faults } = mergeBody({ title: ticket.title, files: changed, pages: changed.filter(f => SCREEN.test(f)), outputs, n });
  if (faults.length) { const msg = MERGE_ASK_BACK(faults); throw Object.assign(new Error(msg), { reask: msg }); }
  throw Object.assign(new Error(`pull request ${n} waits for the owner's yes`), { blocked: true, question: { approval, class: 'brand',
    text: 'This change is for your look. Merge it?', body,
    choices: [{ label: 'Merge it', description: 'The change goes live as the pictures show it.' }, { label: 'Do not merge', description: 'With a note, the work goes back to be fixed. With no note, the run stops.' }],
    suggestion: 'Merge it', evidence: [`pull request ${n}`], files: dir ? make.attachments.map(f => resolvePath(dir, f)) : [], ...(kept.length ? { attachments: kept } : {}) } });
}

const REPORT_ROOM = 30_000; // characters of the children's reports a review reads, in all
// A held-merge alarm raised before the repair ticket of a red main was filed: the wait is on the card now, so the alarm goes.
const clearHeldAlarm = (db, ticket) => clearMergeStuck(db, ticket.id, ['held']);
// Whether main changed a file of the pull request since the main commit its checks ran on: { file, pr }, or { file: null } when the
// files cannot be read (it then waits and looks again, and never merges unchecked), or null when no file is shared. A hub that cannot
// compare says nothing.
const clashOf = async (h, n) => {
  if (!h.mainClash) return null;
  try { return await h.mainClash(n); } catch (error) { return { file: null, pr: null, error }; }
};
const clashWhy = (c, n) => (c.file ? `main changed ${c.file}${c.pr ? ` in pull request ${c.pr}` : ''} after the checks of pull request ${n} ran, so they run again on the newest main` : `the files of pull request ${n} cannot be read against main, so it looks again`);
const REARM_TRIES = 3, MERGE_GRACE_MINUTES = 10, MERGE_ALARM_MINUTES = 60;
const EMPTY = Symbol('empty');
const CANCEL_RERUNS = 3; // reruns of one cancelled run before its cancelled checks count as failed

export function builtins(adapters, rules = {}) {
  const hub = (ticket, run) => hubFor(adapters, ticket, run);
  // A pull request that changes no file repeats work main already holds: the host refuses it (cause code pr-empty). It is closed
  // and the run goes on as one with no pull request, so the refusal never stops the run or asks the owner.
  const emptyIsDone = async (db, run, ticket, go) => {
    try { return await go(); }
    catch (e) {
      if (e?.faultCause !== 'pr-empty') throw e;
      const h = hub(ticket, run), n = pullOf(db, run);
      const branch = (await h.pr?.(n).catch(() => null))?.branch;
      await h.closePr?.(n, 'Closed by the engine: this pull request changes no file against main, so its work is already on main.');
      if (branch) await h.deleteBranch?.(branch);
      return NO_CHANGE;
    }
  };
  const timeoutOf = step => step.timeout ? step.timeout * 1000 : rules.policy?.stepTimeout;
  // The output of the work's own command is content, not a fault of the transport: its text (a test that prints
  // 'connection refused' or 'database is locked') must not read as a network or local fault. A command that exits
  // non-zero is tagged fatal, so it goes to onFail or fails the step; a timeout, an abort or a spawn fault keeps its own kind.
  const content = e => { if (typeof e?.code === 'number' && !e.timedOut && !e.aborted && !e.kind) e.kind = 'fatal'; throw e; };
  // Page work (a merged pull request that changes web/ in a repository whose web/page.json makes it the app page's source) is
  // done only once the page the engine serves holds its merge commit (src/page-source.mjs); null for any other work.
  const pageLiveOf = async (db, run, ticket, outputs) => {
    const path = rules.repoInfo?.[ticket.repo]?.path, n = db?.pr?.(run);
    if (!rules.web || !path || !n || noPr(outputs) || !existsSync(join(path, 'web', 'page.json'))) return null;
    const h = hub(ticket, run);
    try {
      if (!(await h.files(n)).some(f => f.startsWith('web/'))) return null;
      const shipped = await h.mergeCommit(n);
      return shipped ? await pageLive(await servedPage(rules.web), shipped, h) : null;
    } catch (e) { return { live: false, why: `The served page could not be checked: ${String(e?.message ?? e).slice(0, 200)}` }; }
  };
  const code = {
    'shell': async ({ step, ticket }) => (await exec('sh', ['-c', step.command ?? 'true'], { env: { OF_TICKET: ticket.id }, timeout: timeoutOf(step) }).catch(content)).trim(),
    'question.ask': ({ db, ticket, step }) => raise(db, ticket.id, { need: { kind: 'ticket' }, text: step.text ?? `Is ${ticket.id} ready to go on?`, body: step.body, choices: step.choices, class: step.class, suggestion: step.suggestion, evidence: step.evidence }, adapters, rules),
    'repo.check': async ({ run, ticket, step }) => {
      const cwd = step.cwd ?? (await adapters.agent?.dir?.({ run, ticket }));
      return (await exec('sh', ['-c', step.command ?? 'true'], { cwd: cwd ?? undefined, env: { OF_TICKET: ticket.id }, timeout: timeoutOf(step) }).catch(content)).trim().slice(-2000);
    },
    'design.pageTicket': ({ ticket }) => pageTicket(ticket),
    'design.pageChanged': async ({ run, ticket }) => {
      const cwd = await adapters.agent?.dir?.({ run, ticket });
      const git = args => exec('git', args, { cwd: cwd ?? undefined, timeout: 60000 }).catch(() => '');
      const base = (await git(['merge-base', 'HEAD', 'origin/HEAD'])).trim() || (await git(['merge-base', 'HEAD', 'origin/main'])).trim();
      const files = (await git(['diff', '--name-only', base || 'HEAD'])).split('\n').map(f => f.trim()).filter(Boolean);
      return pageFiles(files, f => SCREEN.test(f)).length > 0;
    },
    'design.pageCheck': ({ outputs }) => {
      if (outputs.pagereview?.skipped || !outputs.pagereview) return 'no page changed';
      const faults = pageFaults(outputs);
      if (faults.length) { const msg = PAGE_METHOD_BACK(faults); throw Object.assign(new Error(msg), { reask: msg }); }
      return 'the brief, the reference board and a passed review are held';
    },
    'design.seal': async ({ db, run, ticket, outputs }) => sealReview(db, { dir: await adapters.agent?.dir?.({ run, ticket }), outputs, ticket, run }),
    'tracker.comment': async ({ db, run, ticket, outputs, step }) => {
      const text = report(outputs, await pageLiveOf(db, run, ticket, outputs));
      return adapters.tracker?.comment?.(ticket.id, text, `report:${run}${step?.id ? `:${step.id}` : ''}`);
    },
    // The push, the pull request and the release name their ticket: the engine's outbound screen (src/engine.mjs) reads them.
    // A branch whose merge would change nothing (main already holds the work) is not pushed: no pull request, the build ends done.
    // Unless the owner had its stopped lines taken out (OSS-3502): then main holds none of it, and the ticket stops, not done.
    // The same holds when the agent itself says it changed nothing after the lines were taken out: that check comes first.
    'github.push': async ({ db, run, ticket, outputs, step }) => {
      const none = () => {
        const back = db && takenOutBack(db, ticket.id);
        if (back) throw back;
        return NO_CHANGE;
      };
      if (noPr(outputs)) return none();
      const a = { branch: branchOf(ticket, outputs, step, adapters.agent?.branchPrefix), base: step.base, cwd: step.cwd, ticket: ticket.id };
      if ((await hub(ticket).changed?.(a)) === false) return none();
      // A fault fix names the test that reproduces the cause, in a file its change holds (src/fault-watch.mjs): sent back twice, then it fails.
      if (db && isFaultFix(db, ticket.id)) {
        const r = Object.values(outputs).findLast(v => v?.status === 'done' || v?.faultTest) ?? {};
        const files = await Promise.resolve(hub(ticket).changedFiles?.(a)).catch(() => null);
        const bad = files && faultTestFault(r, files);
        if (bad) throw Object.assign(new Error(`invalid result: ${bad}`), { sendBack: `Your result is not taken: invalid result: ${bad} Fix it, commit, and send the whole RESULT line again with "faultTest".` });
      }
      try { return await hub(ticket).push(a); }
      catch (e) {
        // A branch of old history is never pushed. The clone's old branches leave refs/heads and refs/remotes, the next try starts from the
        // remote main, and the ticket gets one plain line. The owner is asked nothing.
        if (!e?.oldHistory) throw e;
        const moved = await adapters.agent?.restartFromMain?.({ run, ticket }).catch(() => []) ?? [];
        const text = oldHistoryLine(moved);
        db.addEntry({ ticket: ticket.id, kind: 'note', key: `old-history:${run}`, body: { text } });
        throw Object.assign(new Error(`${e.message}. ${text}`), { kind: 'transient' });
      }
    },
    'github.pr.open': async ({ db, run, key = '', ticket, outputs, step }) => {
      if (noPr(outputs)) return NO_CHANGE;
      const pr = { branch: branchOf(ticket, outputs, step, adapters.agent?.branchPrefix), title: step.title ?? ticket.title ?? ticket.id, body: step.body ?? 'Built by Outcome Factory.' /* no ticket id: the engine finds the ticket by its record and writes Done itself after the merge (src/pull-record.mjs) */, base: step.base };
      // Its kind, from the agent's result: the gate check fails a pull request without one, and the release sets the version from it.
      // A result that names none (a fix round's, often) is a fix: only a feature needs the note, so the gate never fails on a missing
      // line (pull request 667). A body the step gives with its own kind keeps it.
      const kind = Object.values(outputs).findLast(v => v?.prKind)?.prKind ?? (kindOf(pr.body) ? null : 'fix');
      // A feature's note, in lines the gate check (scripts/pr-kind.mjs) and the release read by pull request.
      const out = Object.values(outputs).findLast(v => v?.prKind) ?? {};
      // A later round (a fix round, or one that settles a conflict with main) may give its note again without every field: the
      // pull request keeps the field it already holds, so the gate does not fail on a walkthrough the round left out (pull request 253).
      const held = kind === 'feature' && !out.noNote && !(out.title && out.note && out.picture && out.steps)
        ? noteOf((await Promise.resolve(hub(ticket).findPr?.(pr.branch)).catch(() => null))?.body ?? '') : {};
      const note = kind === 'feature' ? [['Title', out.title ?? held.title], ['Note', out.note ?? held.note], ['Picture', out.picture ?? held.picture],
        ['Steps', out.steps ? (typeof out.steps === 'string' ? out.steps : JSON.stringify(out.steps)) : held.steps], ['No note', out.noNote]]
        .filter(([, v]) => v).map(([k, v]) => `${k}: ${String(v).replace(/\s+/g, ' ').trim()}`) : [];
      // A note under an outcome (not the standing fix outcome, which never closes) names it: the release holds the note until
      // that outcome is done (scripts/release-notes.mjs).
      const root = rootOf(db, ticket.id);
      if (note.length && !out.noNote && root !== ticket.id && root !== (rules.filing?.alarms?.under ?? null) && OUTCOME.test(root)) note.push(`Outcome: ${root}`);
      if (note.length) pr.body += `\n\n${note.join('\n')}`;
      // A build of something seen: its screenshots go on the ticket (the tracker's upload) and in the body, with its mock lines.
      const shown = db.runInputs(run).filter(i => i.role === 'screens').at(-1);
      if (shown) {
        const { screens, mock } = JSON.parse(String(db.blob(shown.hash).data));
        for (const s of screens) {
          if (!adapters.tracker?.attach || !tracked(ticket, adapters.tracker.name)) break;
          try { s.url = await adapters.tracker.attach(ticket.id, { name: s.name ?? `${s.label}.png`, type: s.type ?? 'image/png', data: db.blob(s.hash).data }) ?? null; } catch { s.url = null; }
        }
        const lines = [...screenLines(screens), ...mockLines(mock)];
        if (lines.length) pr.body += `\n\n${lines.join('\n')}`;
      }
      // A fault fix is only part of its ticket: the ticket stays open and watches until the fault is shown gone (src/fault-watch.mjs).
      if (db && isFaultFix(db, ticket.id)) pr.body += '\n\nPart of an engine fault fix: its ticket stays open until the fault is shown gone.';
      if (kind) pr.body += `\n\nKind: ${kind}`;
      // A feature's note is checked with the gate's own rules (scripts/pr-kind.mjs) before the pull request takes it: a note that
      // breaks them goes back to the build at once, so it spends no CI run and no fix round of the merge wait (pull request 251).
      const checkSteps = step.with?.checkSteps !== false; // on unless a runbook turns it off: a board whose copy of the runbook lacks the line must not open a pull request the gate refuses
      let gap = kind === 'feature' ? noteGap(pr.body, { checkSteps }) : null;
      // Once those send-backs are spent, a note of several sentences is cut to its first one that passes, so the run goes on.
      const sent = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${key.slice(run.length + 1)}:`)).length;
      const spent = gap && sent >= (step.maxRedo ?? 2), held0 = spent ? noteOf(pr.body) : {};
      const was = spent ? held0.note : null, mended = was && mendNote(was), shorter = spent && held0.title && mendTitle(held0.title);
      let fixed = pr.body;
      if (mended) fixed = fixed.replace(`Note: ${was}`, `Note: ${mended}`);
      if (shorter) fixed = fixed.replace(`Title: ${held0.title}`, `Title: ${shorter}`);
      // A walkthrough still on no control, or asking for an action with no until, loses those steps; with none left the note goes and
      // the pull request says why (a feature with no walkthrough has no note to draw).
      const steps = spent && checkSteps && held0.steps && stepsOf(held0.steps), mendedSteps = steps && mendSteps(steps);
      if (mendedSteps && JSON.stringify(mendedSteps) !== JSON.stringify(steps)) {
        fixed = mendedSteps.length ? fixed.replace(`Steps: ${held0.steps}`, `Steps: ${JSON.stringify(mendedSteps)}`)
          : fixed.split('\n').filter(l => !/^\s*(Title|Note|Picture|Steps):/.test(l)).join('\n').replace(/\n*$/, '\nNo note: its walkthrough named no control of the app.\n');
      }
      if (fixed !== pr.body && !noteGap(fixed, { checkSteps })) { pr.body = fixed; gap = null; }
      // A note no cut can mend (one passive sentence, or a mended one that still has no picture) never stops the run either: once the send-backs are spent the pull request
      // opens as a feature with no note, which the gate takes as a change only a developer feels, and the changelog keeps it.
      if (spent && gap) {
        const bare = pr.body.replace(/^(?:Title|Note|Motion|Still|Picture|Steps|Outcome):.*\r?\n?/gim, '').trimEnd();
        const none = `${bare}\n\nNo note: the release note kept breaking the plain-writing rules, so it is left out.`;
        if (!noteGap(none, { checkSteps })) { pr.body = none; gap = null; }
      }
      if (gap) throw Object.assign(new Error(gap), { faultCause: 'note-refused', sendBack: `The pull request was not opened or updated: the gate check would refuse its release note. ${gap} Give a note that passes in your result, with the same "prKind", "title", "note", "picture" and "steps" fields, and end again.` });
      // GitHub's limit on new pull requests holds this step alone, on one shared wait with one try at a time (src/pr-limit.mjs).
      // New ones also go out at a steady pace; a run whose pull request is open only updates it, so it takes no turn.
      // A run that continues an open pull request (on its branch, or the one the ticket says to continue) updates that one: no turn
      // for a new one (src/continue-pr.mjs). A merged one with no new commits ends the step. Else the reason is kept for the card.
      let cont = db.pr(run) ? {} : await continuedPr(hub(ticket), ticket, pr.branch, step.cwd).catch(() => ({}));
      // On another branch: the run's new commits go to that branch, forward only. A refused push keeps the path of a new pull request.
      if (cont.to && (await hub(ticket).changed?.({ branch: pr.branch, base: step.base, cwd: step.cwd, ticket: ticket.id })) !== false) {
        try { await hub(ticket).push({ branch: pr.branch, to: cont.to, cwd: step.cwd, ticket: ticket.id }); }
        catch (e) { cont = { why: `the run's commits could not be pushed to branch ${cont.to} of pull request ${cont.pr.number}: ${String(e?.message ?? e).slice(0, 160)}` }; }
      }
      if (cont.merged && (await hub(ticket).changed?.({ branch: pr.branch, base: step.base, cwd: step.cwd, ticket: ticket.id })) === false) return NO_CHANGE;
      if (cont.why) db.addEntry({ ticket: ticket.id, kind: 'note', key: `continue-pr:${run}`, body: { text: `This run does not continue an open pull request: ${cont.why}.` } });
      let url;
      if (cont.pr) {
        db.setPr(run, cont.pr.number);
        url = await hub(ticket).openPr({ ...pr, ...(cont.to && { branch: cont.to }), ticket: ticket.id, turnTaken: true }); // it finds the open one and only updates its body
      } else {
        const limited = prLimitHold(db, run, { paced: !db.pr(run), rank: rankOf(db, ticket) });
        if (limited) throw limited;
        try { url = await hub(ticket).openPr({ ...pr, ticket: ticket.id, turnTaken: true }); } // the turn was taken above
        catch (e) { throw prLimitSettle(db, run, e) ?? e; }
        prLimitSettle(db, run, null);
      }
      // The run's one pull request fact: later steps and the controller read it, never an output.
      db.setPr(run, Number(/\/pull\/(\d+)/.exec(url)?.[1]));
      recordPull(db, { ticket: ticket.id, repo: hub(ticket).slug, branch: cont.to ?? pr.branch, number: db.pr(run) });
      if (kind) db.meta(`kind:${run}`, kind);
      return url;
    },
    'github.pr.arm': async ({ db, run, ticket, outputs }) => {
      if (noPr(outputs)) return null;
      const n = pullOf(db, run);
      await ownerYes(db, run, ticket, outputs, n, adapters);
      // Main changed a file of this pull request since its checks ran (or the files cannot be read): never armed. The merged wait brings
      // it up to date, arms it and merges it once its checks pass again (OSS-5217).
      if (await clashOf(hub(ticket, run), n)) return MERGE_LATER;
      const onRace = head => laterAt(db, raceKey(run, head));
      return emptyIsDone(db, run, ticket, () => hub(ticket, run).armMerge(n, undefined, { repair: isRepair(ticket), onRace }));
    },
    'github.pr.merge': async ({ db, run, ticket, step }) => emptyIsDone(db, run, ticket, () => hub(ticket, run).merge(pullOf(db, run), { auto: !!step.auto, repair: isRepair(ticket) })),
    // Each child carries its kind: work, or gate (a closing ticket or round review that closes with the outcome), and
    // its line (the outcome's Done-when line it serves, or null), its alarms (engine faults) when it has any; the outcome's own alarms come last, as an item of kind outcome.
    'outcome.children': reads(({ db, ticket }) => {
      // The owner's answer at a watched line's date is written first, so this review reads the lines as he left them.
      applyWatchAnswer(db, ticket.id, rules.policy ?? DEFAULT_POLICY, adapters.tracker?.name);
      const alarmed = t => { const a = db.alarms(t.id); return a.length ? { ...t, alarms: a } : t; };
      const own = db.alarms(ticket.id);
      let room = REPORT_ROOM;
      const kids = db.children(ticket.id), over = kids.filter(t => t.kind !== 'gate' && CLOSED_STAGE.includes(t.stage)), told = new Map(over.map(t => [t.id, {}]));
      const take = (s, max) => { const text = String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, Math.max(0, Math.min(max, room))); room -= text.length; return text; };
      // What each finished child left open, its result and how its earlier attempts ended: what the review files from. The newest child
      // first, the open parts of every child before any result; the results take at most half of the room, so the reports keep theirs.
      // The tickets of a line this run files for come before both: their open parts are why it runs.
      const gapped = gapLines(db, ticket), left = new Set(gapped.flatMap(g => g.left)), served = new Set(gapped.map(g => g.line));
      const turnOf = t => (left.has(t.id) ? 0 : [t.line].flat().some(n => served.has(n)) ? 1 : 2);
      const newest = [...over].sort((a, b) => turnOf(a) - turnOf(b) || (b.updated ?? 0) - (a.updated ?? 0));
      for (const t of newest) {
        const { missing, findings } = missingOf(db, t.id), at = told.get(t.id);
        const parts = missing.map(m => ({ ...m, part: take(m.part, 600) })).filter(m => m.part), found = findings.map(({ title, text, repo }) => ({ title: take(title, 200), text: take(text, 600), repo })).filter(f => f.title);
        if (parts.length) at.missing = parts;
        if (found.length) at.findings = found;
      }
      const keepRoom = room / 2;
      for (const t of newest) {
        if (room <= keepRoom) break;
        const runs = db.runsOf(t.id), last = runs.findLast(r => r.state === 'done'), at = told.get(t.id);
        const said = last && db.runSteps(last.id).map(s => s.output?.result).filter(x => typeof x === 'string' && x.trim()).at(-1);
        const result = take(said, 600);
        const attempts = runs.filter(r => r.state === 'failed').slice(-3).map(r => ({ run: r.id, reason: take(db.runSteps(r.id).findLast(s => s.state === 'failed')?.output?.error ?? r.end_reason ?? 'no reason was kept', 300) })).filter(a => a.reason);
        if (result) at.result = result;
        if (attempts.length) at.attempts = attempts;
      }
      // A child that wrote a report carries it here, so the review can put the whole result to the owner as one report.
      const reported = t => {
        const made = db.runsOf(t.id).flatMap(r => db.runInputs(r.id)).filter(i => i.role === 'documents').at(-1);
        if (!made) return {};
        const { result, documents } = JSON.parse(String(db.blob(made.hash).data));
        return { report: { result, documents: documents.map(a => { const text = textOf(db, a).slice(0, room); room -= text.length; return { name: a.name, text }; }) } };
      };
      // The outcome's lines, as the last review left them (state, value, method, next look, date), and the database a review reads
      // them from, read-only: each look measures again the same way.
      const iso = ms => (ms == null ? null : new Date(ms).toISOString());
      // A line with a proof carries its `proof` (the spec, or { reason }): the review never judges it, and the proof check reads it.
      const lines = db.lines(ticket.id).map(l => ({ line: l.line, ...(l.key ? { key: l.key } : {}), ...(l.after ? { after: l.after } : {}), text: l.text, state: l.state, value: l.value, method: l.method, next: iso(l.next), date: iso(l.due), ...(l.proof ? { proof: l.proof } : {}), ...(l.settled ? { settled: l.settled } : {}) }));
      // The owner's answers on this outcome and the tickets under it: a line one of them waives or drops is ended "waived" or
      // "dropped" with that answer, never asked again.
      const answers = ownerAnswers(db, ticket.id).slice(-40);
      // A line review (other work of the outcome is still open): `judge` names the finished lines, the only ones this run judges.
      const judge = finishedLines(db, ticket);
      // The proof lines this run files for and never judges. A run that only they start carries an empty `judge`: a line review too.
      const gaps = gapped.map(({ line, why, reason, finished }) => ({ line, why, reason, finished }));
      const lineOnly = judge.length > 0 || (gaps.length > 0 && gapsOnly(db, ticket));
      // The merged fixes of this watch's findings: a look says for each one it sees again whether its state holds the fix (holdsFix).
      const fixes = db.findings(ticket.id).filter(f => f.state === 'fixed' && f.fixedIn).map(f => ({ fingerprint: f.fingerprint, ticket: f.fix, fixedIn: f.fixedIn }));
      // A fixed finding with no `fixedIn` has no fix that anything holds: the proof counts it as a problem, never as fixed.
      const unfixed = db.findings(ticket.id).filter(f => f.state === 'fixed' && !f.fixedIn).map(f => ({ fingerprint: f.fingerprint, ticket: f.fix ?? null }));
      // A child whose report says Gate FAIL with findings of the owner nobody asked: the apply step asks them (src/build-findings.mjs).
      const unaskedOf = t => { const f = t.kind === 'gate' ? [] : unaskedFindings(db, t.id); return f.length ? { unasked: f.map(x => x.title || x.key) } : {}; };
      // A child's last pull request and the kind it was marked with, so the review can check the kind against the change.
      const pulled = t => {
        const r = db.runsOf(t.id).findLast(r => db.pr(r.id));
        return r ? { pull: { number: db.pr(r.id), kind: db.meta(`kind:${r.id}`) ?? null } } : {};
      };
      // `created` is when the child was made (the stored creation time, never a later sync): a rule that counts days from a ticket reads it.
      return [...kids.map(t => alarmed({ id: t.id, title: t.title, stage: t.stage, kind: t.kind, created: iso(t.created), line: t.line ?? null, ...(t.tie ? { tie: t.tie } : {}), blockers: t.blockers, ...pulled(t), ...told.get(t.id), ...reported(t), ...unaskedOf(t) })),
        ...(own.length ? [{ id: ticket.id, kind: 'outcome', alarms: own }] : []),
        ...(lines.length ? [{ id: ticket.id, kind: 'lines', database: db.file ? `file:${db.file}?mode=ro` : null, lines, ...(lineOnly ? { judge } : {}), ...(gaps.length ? { gaps } : {}), ...(fixes.length ? { fixes } : {}), ...(unfixed.length ? { problems: unfixed.map(u => `${u.fingerprint} is fixed with no fixedIn${u.ticket ? ` (fix ${u.ticket})` : ''}: no merged change holds it`) } : {}), ...(answers.length ? { answers } : {}), ...(lastAudit(db, ticket.id) ? { audit: lastAudit(db, ticket.id) } : {}) }] : [])];
    }),
    // What the review's agent needs to decide a filing shape: the preferences that apply, the open outcomes it may extend, the
    // configured repos, and the owner's picked findings that wait for a shape (src/filing.mjs).
    // The done report of a closed outcome (src/report.mjs): its board data, then the agent's report checked and saved.
    'report.data': reads(({ db, ticket }) => reportData(db, ticket)),
    'report.save': data(ctx => saveAgentReport(ctx.db, ctx)),
    // The proof check of an outcome's due proofs (src/proof-read.mjs): the due proofs, whether one is left to read, then the count.
    'proofs.due': ({ db, ticket }) => readDue(db, ticket, { ctx: { slug: n => adapters.repoInfo?.[n]?.github, checkouts: Object.values(adapters.repoInfo ?? {}).map(r => r?.path).filter(Boolean), ...adapters.proofRead } }),
    'proofs.any': data(({ outputs }) => (outputs.due?.proofs?.length ?? 0) > 0),
    'proofs.count': data(({ db, run, ticket, outputs }) => countProofs(db, run, ticket, outputs, adapters, rules)),
    // The why step runs only when the count left a proof red; explain acts on its picks (src/proof-why.mjs).
    'proofs.red': data(({ outputs }) => (outputs.count?.red?.length ?? 0) > 0),
    'proofs.explain': data(({ db, run, ticket, outputs }) => explainRed(db, run, ticket, outputs, adapters, rules, PROOF_SENDS)),
    'outcome.filing': reads(({ db, ticket, step }) => ({ ...filingContext(db, rules, ticket, { parentJob: adapters.tracker?.parentJob ?? 'review' }), ...(step.only ? { only: true } : {}) })),
    // Any fault in applying a review sends the review back with review words, never the build's "fix it and commit".
    // A child's findings left unasked (Gate FAIL in its report) are asked first: never closed with the outcome (src/build-findings.mjs).
    'outcome.apply': data(async ({ db, run, ticket, outputs, step }) => (await askChildFindings(db, adapters, rules, ticket.id), applyReview(db, run, ticket, outputs, adapters, rules, { rounds: step.rounds ?? rules.policy?.reviewRounds ?? REVIEW_ROUNDS, redo: !!step.onFail })
      .then(done => { lookedAtGaps(db, run, ticket.id, outputs, done); return done; })
      .catch(e => { throw e?.reask ? e : Object.assign(e instanceof Error ? e : new Error(String(e)), { reask: reviewRedo(e) }); }))),
    // The PostHog watcher's look (src/posthog-watch.mjs): its answer is an outcome review that waits, read by outcome.apply.
    'posthog.look': ({ db, ticket, step }) => posthogLook({ db, ticket, step, adapters, fetchFn: adapters.fetch }),
    // A grouping look starts its agent only when the look found new reports (src/watch.mjs groupContext).
    'watch.fresh': data(({ outputs }) => Object.values(outputs).some(v => Array.isArray(v?.fresh) && v.fresh.length > 0)),
    'github.release': async ({ run, ticket, step }) => hub(ticket, run).release({ tag: step.tag, title: step.title, notes: step.notes, target: step.target, ticket: ticket.id }),
  };
  const waits = {
    // While it waits, ctx.said names the pull request and what it waits for (checks that run, or the merge): the runner keeps it
    // on the waiting step, and the explainer says it on the card in place of the bare stage.
    'github.pr.merged': wakesOn(['pr.merged', 'check.finished'], async ctx => {
      const { db, run, ticket, outputs } = ctx;
      if (noPr(outputs)) return true;
      const n = pullOf(db, run);
      // The checks of a ticket's pull request run again (the budget wait starts the waiting ones: src/actions-budget.mjs).
      const rerunOf = (id, pr) => hub(db.ticket(id) ?? ticket, db.runsOf(id).findLast(r => db.pr(r.id))?.id ?? run).rerunFailed(pr);
      const { state, conflicting, behind, checks, branch, head, armed: armedOn, changed, unknown } = await hub(ticket, run).pr(n);
      ctx.said = { pr: n, on: checks.pending.length ? 'checks' : 'merge' };
      // After a race with another merge the next ask waits for its time; the look before it has read the state again.
      const race = raceKey(run, head);
      const raced = () => laterAt(db, race);
      // The host refuses to arm a pull request that changes no file (cause code pr-empty): it is closed and the run goes on as merged.
      const arm = async () => {
        if (pendingLater(db, race)) return MERGE_LATER;
        try { return await hub(ticket, run).armMerge(n, undefined, { repair: isRepair(ticket), onRace: raced }); }
        catch (e) { if (e?.faultCause === 'pr-empty') return EMPTY; throw e; }
      };
      const closeEmpty = async () => {
        await hub(ticket, run).closePr?.(n, 'Closed by the engine: this pull request changes no file against main, so its work is already on main.');
        clearMergeStuck(db, ticket.id);
        if (branch) await hub(ticket, run).deleteBranch?.(branch);
        return true;
      };
      // Green pull requests of the repository merge as a group after one check of all of them together (src/merge-group.mjs).
      // Main changed one of its files since its checks ran: then it waits for the turn too, in a repository that does not ask for branches up to date.
      let clash = null;
      const settled = state === 'open' && !conflicting && !checks.pending.length && !checks.failing.length;
      if (settled) clash = await clashOf(hub(ticket, run), n);
      const mayStart = async () => { await adapters.lookMain?.(hub(ticket, run)); return !redWhy(db, hub(ticket, run).slug); };
      const group = settled ? await groupTurn(db, hub(ticket), run, ticket, { behind, clash: !!clash?.file && !isRepair(ticket), ...(!behind && { mayStart }) }) : db.meta(`landed:${run}`) ? { landed: db.meta(`landed:${run}`) } : null;
      if (group?.bad) throw Object.assign(new Error(`checks failed on pull request ${n} in the group check on pull request ${group.bad.check}: ${group.bad.failing.join(', ')}`), { checksFailed: true, kind: 'checks-failed', pr: n, head, failedTests: [], failedLog: group.bad.log });
      // The named deadlines of a merge wait. No timer repeats: each is set once for a head, and one that passed is not set again
      // (the engine wakes the run for every other change: src/controller.mjs mergeLookTick).
      const dueAt = what => db.alarmed(`held:${what}`).until;
      const deadline = (what, minutes) => {
        if (!db.alarmed(`held:${what}`).count) db.alarm({ key: `held:${what}`, until: db.now() + minutes * 60000 });
        return dueAt(what);
      };
      const past = (what, minutes) => { const had = db.alarmed(`held:${what}`).count; return db.now() >= deadline(what, minutes) && !!had; };
      const hourAlarm = why => { if (past(`hour:${run}:${head}`, MERGE_ALARM_MINUTES)) raiseMergeStuck(db, ticket.id, 'held', `pull request ${n} has not merged in ${MERGE_ALARM_MINUTES} minutes: ${String(why).slice(0, 300)}`); };
      const soonest = ats => { const at = Math.min(...ats.filter(t => t > db.now())); return Number.isFinite(at) ? at - db.now() : undefined; };
      if (state !== 'open' || conflicting || (checks.failing.length && !checks.pending.length) || group?.landed) releaseTurn(db, run, ticket);
      // A held alarm describes a wait with nothing to fix. A closed, conflicting or failing pull request goes back to its build instead, so the alarm is out of date.
      if (state !== 'merged' && (state !== 'open' || conflicting || (checks.failing.length && !checks.pending.length))) clearHeldAlarm(db, ticket);
      if (state === 'merged' || group?.landed) {
        clearMergeStuck(db, ticket.id);
        // The trial of group merging compares with this: the time of a single merge, from the first wait for its turn.
        if (!group?.landed && db.meta(`armed:${run}`)) db.kv(`trial:single:${run}:${n}`, JSON.stringify({ ticket: ticket.id, trial: 'single', size: 1, ms: db.now() - Number(db.meta(`armed:${run}`)) }));
        // The pull request link on the tracker ticket, so the owner still sees it there (one comment for each pull request).
        if (tracked(ticket, adapters.tracker?.name)) try { await adapters.tracker.comment?.(ticket.id, `Pull request merged: https://github.com/${hub(ticket, run).slug}/pull/${n}`, `merged:${run}:${n}`); } catch { /* the link is a courtesy: the merge stands */ }
        // The merge as an event on the ticket: it wakes the merge waits of the other tickets of its repository (src/controller.mjs).
        db.addEvent({ key: `engine:merged:${run}:${n}`, source: 'engine', type: 'pr.merged', ticket: ticket.id, payload: { number: n } }, { handled: true });
        // A watch finding fixed by this ticket is fixed now, in the state that holds the merge (src/watch.mjs).
        await fixMerged(db, ticket.id, hub(ticket, run), n);
        if (branch) await hub(ticket, run).deleteBranch?.(branch);
        return true;
      }
      if (state === 'closed') {
        // Someone closed the pull request with no merge (the engine's own stray closer, or a person). Its branch still holds the work, so it
        // is opened again once per run and pull request, and the wait goes on. A host that cannot, or a second close, is an engine fault with its own code.
        const key = `reopen-closed:${run}:${n}`;
        if (typeof hub(ticket, run).reopenPr === 'function' && db.kv(key) === null) {
          db.kv(key, '1');
          try { await hub(ticket, run).reopenPr(n); ctx.said.on = 'checks'; return false; } catch { /* the fault below says it */ }
        }
        throw Object.assign(new Error(`pull request ${n} closed without merging`), { kind: 'fatal', faultCause: 'pr-closed', closed: true });
      }
      // In conflict again after a round that settled it: it waits for one of the few places (src/merge-turn.mjs repairTurn).
      if (!conflicting) dropRepair(db, run);
      else if (!repairTurn(db, run, ticket)) {
        ctx.said = { pr: n, on: 'repair', why: `main conflicts with pull request ${n} again: it is repaired when fewer others of its repository are` };
        return false;
      }
      if (conflicting) throw Object.assign(new Error(`merge conflict on pull request ${n}`), { conflict: true, kind: 'conflict', head });
      // Failed checks never merge: once every check has finished, the run goes back to fix them (onConflict).
      // A cancelled check (a lost runner, a newer push) runs again up to CANCEL_RERUNS times per run before it counts as failed:
      // a cancel again after the first rerun is no fault of the branch, and the fix rounds cannot cure it (OSS-4325).
      // Each rerun is recorded after the call succeeds, so a failed call leaves it unspent.
      let again = false;
      for (const url of checks.cancelled) {
        const base = `rerun:${run}:${url}`, spent = [base, ...Array.from({ length: CANCEL_RERUNS - 1 }, (_, i) => `${base}:${i + 2}`)].filter(k => db.entrySeq(k)).length;
        if (spent >= CANCEL_RERUNS) continue;
        await hub(ticket, run).rerun(url);
        db.addEntry({ ticket: ticket.id, kind: 'finding', body: { rerun: url }, key: spent ? `${base}:${spent + 1}` : base });
        again = true;
      }
      if (again) { ctx.said.on = 'checks'; return false; }
      // Checks that are no budget refusal: when the probe's started, the waiting pull requests run again, the oldest first.
      if (!(checks.failing.length && !checks.pending.length) && await budgetOver(db, { ticket, rerun: rerunOf })) ctx.said.on = 'checks';
      if (!checks.pending.length && !db.entrySeq(`ci:${run}:${head}`)) await noteCi(db, run, ticket, hub(ticket, run), n);
      if (checks.failing.length && !checks.pending.length) {
        // A refusal for the Actions budget is no failed test: the run waits at its check (src/actions-budget.mjs).
        try { await hub(ticket, run).checks(n); }
        catch (e) {
          if (!e?.budget) throw e;
          const { soon, until } = await budgetHold(db, { ticket, pr: n, rerun: rerunOf, adapters, rules });
          ctx.said = { pr: n, on: 'budget' }; ctx.soon = soon; ctx.until = until;
          return false;
        }
        // The failing tests go with the error, so the redo can name them. A log that cannot be read never fails the step:
        // the redo then goes without names.
        let failedTests = [];
        try { failedTests = ((await hub(ticket, run).failedTests?.(n)) ?? []).filter(t => t?.name).slice(0, 20); } catch { failedTests = []; }
        // The failing log goes too: a check that names no test (coverage, a lint) is fixed from its log alone (OSS-3372).
        let failedLog = '';
        try { failedLog = String((await hub(ticket, run).failedLog?.(n)) ?? ''); } catch { failedLog = ''; }
        // A gate that failed only because its test legs were cancelled (a newer push or a lost runner cut them off, and the cancel
        // reruns above are spent) says nothing about the branch: a fix round cannot cure it. The jobs run again and the step holds
        // as a transient fault, which has its own limit (OSS-4807).
        if (!failedTests.length && /gate failed:[^\n]*=cancelled/.test(failedLog)) {
          await hub(ticket, run).rerunFailed?.(n);
          throw Object.assign(new Error(`the checks of pull request ${n} were cancelled before they ended: ${checks.failing.join(', ')}`), { kind: 'transient' });
        }
        throw Object.assign(new Error(`checks failed on pull request ${n}: ${checks.failing.join(', ')}`), { checksFailed: true, kind: 'checks-failed', pr: n, head, failing: checks.failing, failedTests, failedLog });
      }
      // The run's own record says the merge is armed; GitHub's answer decides (OSS-4417: GitHub turned an armed merge off on a branch it
      // could not rebase, and the run waited 7 hours on its record). A merge held on purpose (a pause, a main that is red) reads
      // MERGE_LATER in the record, so it is never armed here: the arm above handles it. Done checks only; a run that still waits on them looks again.
      let offWhy = null, rearmAt = 0, later = false; // later: an arm answered MERGE_LATER, so it is tried again
      // Main changed one of this pull request's files since its checks ran: GitHub's automatic merge is turned off (it would merge the
      // moment the checks pass), and the branch is brought up to date below, in its turn. It is armed again once no shared file is left.
      if (!settled && state === 'open') clash = await clashOf(hub(ticket, run), n);
      if (clash && armedOn !== false) await hub(ticket, run).disarmMerge?.(n).catch(() => {});
      if (clash) db.meta(`clash:${run}`, 1);
      // Its group is checked: the automatic merge stays off (main may have moved so that no file is shared any more), or it would merge
      // alone and leave the group. It is armed again below once it is in no group.
      if (group?.on && !behind) {
        if (!clash && armedOn !== false) { await hub(ticket, run).disarmMerge?.(n).catch(() => {}); db.meta(`clash:${run}`, 1); }
        ctx.said = { pr: n, on: 'group', check: group.check, size: group.size };
        ctx.soon = GROUP_LOOK_MS;
        return false;
      }
      // A spent limit waits for its reset (the merge is off by now). Any other fault is tried again, later each time.
      if (clash?.error && (clash.error.retryAt || clash.error.rateLimited)) throw clash.error;
      if (clash && !clash.file) {
        ctx.said = { pr: n, on: 'files', why: clashWhy(clash, n) };
        const ats = [laterAt(db, `files:${run}:${head}`), deadline(`hour:${run}:${head}`, MERGE_ALARM_MINUTES)];
        hourAlarm(ctx.said.why);
        ctx.soon = soonest(ats);
        return false;
      }
      if (!clash && armedOn === false && db.meta(`clash:${run}`)) {
        db.meta(`clash:${run}`, null);
        const armed = await arm();
        if (armed === EMPTY) return closeEmpty();
        ctx.soon = soonest([deadline(`hour:${run}:${head}`, MERGE_ALARM_MINUTES), pendingLater(db, race) || (armed === MERGE_LATER && laterAt(db, `arm:${run}:${head}`))].filter(Boolean));
        return false;
      }
      const claimed = Object.values(outputs).includes('armed') && !Object.values(outputs).includes(MERGE_LATER);
      if (claimed && !clash && armedOn === false && !checks.pending.length && !checks.failing.length) {
        if (changed === 0) {
          // No file differs from main: the work is there already, so the pull request is closed and the run goes on as merged.
          await hub(ticket, run).closePr?.(n, 'Closed by the engine: this pull request changes no file against main, so its work is already on main.');
          clearMergeStuck(db, ticket.id);
          if (branch) await hub(ticket, run).deleteBranch?.(branch);
          return true;
        }
        const key = `rearm:${run}`, spent = db.alarmed(key).count;
        if (spent >= REARM_TRIES) offWhy = `GitHub turned the automatic merge of pull request ${n} off, and it was armed again ${REARM_TRIES} times`;
        else {
          offWhy = `GitHub turned the automatic merge of pull request ${n} off`;
          try {
            const said = await arm();
            if (said === EMPTY) return closeEmpty();
            if (said === MERGE_LATER) { later = true; offWhy += ' and it cannot be armed yet: a check runs, main is red or the branch conflicts'; }
            else { db.alarm({ key }); offWhy += `, so it was armed again (${spent + 1} of ${REARM_TRIES})`; }
          } catch (e) {
            if (e.kind === 'transient' || e.noRebase) throw e; // a branch GitHub cannot rebase goes back to its build (src/diagnose.mjs)
            db.alarm({ key }); offWhy += `, and arming it again failed: ${e.message}`;
          }
        }
        ctx.said = { ...ctx.said, why: offWhy };
        if (spent < REARM_TRIES) rearmAt = laterAt(db, `rearm:${run}:${head}:${spent}`);
        else raiseMergeStuck(db, ticket.id, 'merge-off', `pull request ${n} has not merged: ${offWhy.replace(/\s*\(\d+ of \d+\)/g, '').slice(0, 300)}`);
      }
      // GitHub has not worked out yet whether the branch merges or is behind (it does so after a move of main): nothing is brought up
      // to date and nothing leaves the line on a guess. It is read again shortly.
      if (unknown && !clash) {
        const was = db.waitingStep(run)?.output?.said;
        const why = 'GitHub has not worked out yet whether it can merge';
        // One that waits for the turn keeps its place; one that was handed the turn holds it, so the look does not start it again.
        ctx.said = was?.on === 'turn' && turnHolder(db, ticket) !== run ? { ...was, why } : { ...ctx.said, why };
        const tip = db.kv(`mainred:tip:${String(hub(ticket, run).slug).toLowerCase()}`) ?? '';
        const ats = [rearmAt, laterAt(db, `unknown:${run}:${head}:${tip}`), deadline(`hour:${run}:${head}`, MERGE_ALARM_MINUTES)];
        hourAlarm(why);
        ctx.soon = soonest(ats);
        return false;
      }
      if (group?.hold) { ctx.soon = GROUP_HOLD_MS; return false; }
      if (group?.on) { ctx.said = { pr: n, on: 'group', check: group.check, size: group.size }; ctx.soon = GROUP_LOOK_MS; return false; }
      // A repository that wants branches up to date never merges one that is behind main: bring it up to date, every time.
      // Falling behind is no fault of the run (other pull requests merged first, and each update starts the checks again):
      // no rebuild cures it, so it never fails the step. Past limits.transientTries updates in a run it is said as an alarm
      // on the ticket, since each update gives the pull request a new head and the held alarm below never comes due.
      if (behind || clash) {
        // One pull request of the repository has the turn to be brought up to date: the others wait for it (src/merge-turn.mjs).
        const turn = mergeTurn(db, run, ticket);
        if (!turn.mine) { ctx.said = { pr: n, on: 'turn', ahead: turn.ahead, ...(clash && { why: clashWhy(clash, n) }) }; return false; }
        // A red main merges nothing, so an update would start a macOS job for a pull request that cannot merge. It waits; the repair is no exception.
        if (!isRepair(ticket)) {
          await adapters.lookMain?.(hub(ticket, run));
          const red = redWhy(db, hub(ticket, run).slug);
          if (red) { if (/the repair ticket is /.test(red)) clearHeldAlarm(db, ticket); ctx.said = { pr: n, on: 'main', why: red }; return false; }
        }
        // Only a new head is a new fall: a look that reads the same behind head again (GitHub lags after an update) is no new move of main.
        const seen = db.meta(`behind:head:${run}`);
        if (seen !== head) db.meta(`behind:head:${run}`, head);
        const done = seen !== head ? db.alarm({ key: `behind:${run}` }) : db.alarmed(`behind:${run}`).count;
        if (seen !== head && done > (rules.policy?.transientTries ?? DEFAULT_POLICY.transientTries)) {
          const text = `pull request ${n} keeps falling behind its base: other merges keep moving it, and it is brought up to date each time`;
          raiseMergeStuck(db, ticket.id, 'behind-base', text);
          // One typed record for the run and step; the pull request goes on, so no step breaks and no fix is filed here.
          const sid = ctx.key?.slice(run.length + 1) || 'merge';
          recordFault(db, { code: 'behind-base', ticket: ticket.id, run, sid, e: Object.assign(new Error(text), { faultCause: 'behind-base', notThrown: true }), key: `fault:${run}:${sid}:behind`, source: 'behind-base' });
        }
        await hub(ticket, run).updateBranch?.(n);
        ctx.said.on = 'checks'; // the update starts the checks again
        if (clash) ctx.said.why = clashWhy(clash, n);
        return false;
      }
      if (Object.values(outputs).includes(MERGE_LATER)) {
        const said = await arm();
        if (said === EMPTY) return closeEmpty();
        if (said === MERGE_LATER) later = true;
      }
      // No wait is endless or silent. A host can leave a green, armed pull request open for hours with no event to wake the
      // run: the engine then merges it itself. Whatever else holds a merge for an hour is said as an alarm on the ticket.
      let why = offWhy ?? (checks.pending.length ? `checks still pending: ${checks.pending.join(', ')}${checks.running?.length ? ` (waiting for the running ${checks.running.join(', ')})` : ''}` : 'the host does not merge it');
      const armed = Object.values(outputs).some(o => o === 'armed' || o === MERGE_LATER);
      // Armed and green, the host merges in seconds and the engine's look sees it. The grace is the deadline for one that does not.
      const green = armed && !checks.pending.length && !checks.failing.length;
      if (green && past(`green:${run}:${head}`, MERGE_GRACE_MINUTES) && !pendingLater(db, race)) {
        try { const said = await hub(ticket, run).mergeIfReady?.(n, { repair: isRepair(ticket) }); if (said && said !== 'merged') { why = said; later ||= /unknown|base branch was modified/i.test(said); if (BASE_MOVED.test(said)) raced(); } }
        catch (e) { if (e.faultCause === 'pr-empty') return closeEmpty(); if (e.kind === 'transient' || e.noRebase || e.checksFailed) throw e; why = e.message; if (BASE_MOVED.test(why)) raced(); } // a branch GitHub cannot rebase goes back to its build (src/diagnose.mjs)
      }
      // A required check that never started is named: the host only says the merge is blocked.
      if (checks.missing?.length) {
        why = `required check never started on the head: ${checks.missing.join(', ')}`;
        // With no workflow run at all for the head nothing else starts the checks: after 5 minutes they are started again, once for each head.
        if (past(`nostart:${run}:${head}`, 5) && !db.alarmed(`restarted:${run}:${head}`).count) {
          db.alarm({ key: `restarted:${run}:${head}`, until: db.now() + 86_400_000 });
          try { if (await hub(ticket, run).startChecks?.(n)) why += ' (the pull request was closed and opened again to start them)'; } catch { /* the next look reads it again */ }
        }
      }
      // A merge held by a red main says so: since when, and the repair ticket. The engine looks at main once when none is known (src/main-red.mjs).
      // A red main with an open repair ticket is already on the board: the wait is said on the card, not as an alarm.
      let repairFiled = false;
      if ((later || Object.values(outputs).includes(MERGE_LATER)) && !isRepair(ticket)) {
        await adapters.lookMain?.(hub(ticket, run));
        const red = redWhy(db, hub(ticket, run).slug);
        if (red) { why = red; repairFiled = /the repair ticket is /.test(red); ctx.said = { ...ctx.said, why: red, red: true }; } // red: the end of the red main wakes it
      }
      // An alarm raised before the repair ticket was filed stays up otherwise: the wait is on the card now, so the alarm goes.
      if (repairFiled) clearHeldAlarm(db, ticket);
      if (!repairFiled) hourAlarm(why);
      // A check that is still pending an hour on (running or never picked up by a runner) is stuck: its run is cancelled and started again, once for each head. The alarm stays until the merge.
      if (!repairFiled && checks.pending.length && past(`hour:${run}:${head}`, MERGE_ALARM_MINUTES) && !db.alarmed(`restuck:${run}:${head}`).count) {
        db.alarm({ key: `restuck:${run}:${head}`, until: db.now() + 86_400_000 });
        try { await hub(ticket, run).restartStuck?.(n); } catch { /* the next look reads it again */ }
      }
      // Green and refused for something that passes (a run not started yet, a race with another merge, a state not worked out): no
      // change of the pull request may say when, so it is tried again, later each time. The end of a red main wakes it by itself.
      const passAt = green && later && !ctx.said.red ? laterAt(db, `merge:${run}:${head}`) : 0;
      const named = [green && `green:${run}:${head}`, checks.missing?.length && `nostart:${run}:${head}`, !repairFiled && `hour:${run}:${head}`];
      ctx.soon = soonest([rearmAt, passAt, pendingLater(db, race), ...named.filter(Boolean).map(dueAt)]);
      return false;
    }),
    'github.deploy.done': async ({ db, run, ticket, outputs }) => {
      // A fault fix (or one that changed nothing) waits after its deploy until the fault is shown gone: no agent runs and no slot is held.
      const watched = isFaultFix(db, ticket.id);
      if (noPr(outputs)) return watched ? watchFix(db, { ticket, hub: hub(ticket, run), tracker: adapters.tracker, pr: null, outputs, policy: rules.policy }) : true;
      const state = await hub(ticket, run).deploy?.(pullOf(db, run));
      if (state === 'failure') throw Object.assign(new Error(`the deploy of pull request ${pullOf(db, run)} failed`), { kind: 'fatal' });
      const deployed = state == null || state === 'success';
      if (!deployed || !watched) return deployed;
      return watchFix(db, { ticket, hub: hub(ticket, run), tracker: adapters.tracker, pr: pullOf(db, run), outputs, foreign: !!ticket.repo && ticket.repo !== engineRepo(adapters, rules.filing?.alarms), policy: rules.policy });
    },
  };
  return { code, waits };
}

// The lines a line review judges (the `judge` list of the children step's lines item), or null for a whole review. The list is empty
// when only proof lines with a gap started the run: it judges nothing and files for them (`gaps`).
const linesItem = outputs => (Array.isArray(outputs.children) ? outputs.children : []).find(c => c?.kind === 'lines');
const gapsOf = outputs => { const g = linesItem(outputs)?.gaps; return Array.isArray(g) ? g : []; };
const lineReviewOf = outputs => {
  const j = linesItem(outputs)?.judge;
  return Array.isArray(j) && (j.length || gapsOf(outputs).length) ? new Set(j) : null;
};
// The gaps this review looked at, so one finish starts one look (src/router.mjs gapLines). A review that asked the owner, or that
// filed nothing because the tree changed while it ran or the outcome is not fully filed, looks again.
function lookedAtGaps(db, run, outcome, outputs, done) {
  const gaps = gapsOf(outputs);
  if (!gaps.length || done?.verdict === 'ask' || db.entries(outcome, 'note').some(e => [`stale:${run}`, `unfiled:${run}`].includes(e.key))) return;
  const lines = db.lines(outcome);
  db.addEntry({ ticket: outcome, kind: 'note', key: `${GAPS}${run}`, body: { text: `Looked at the open work of line${gaps.length > 1 ? 's' : ''} ${gaps.map(g => g.line).join(', ')}, which the proof check reads.`,
    looked: gaps.map(g => ({ name: lines.find(l => l.line === g.line)?.key ?? g.line, why: g.why, finished: g.finished })) } });
}

// The completion audit (template/index/review.md): the groups a whole review checks before it may say met on merged work.
const AUDIT_GROUPS = ['works', 'trusted', 'finished', 'lean', 'holds'];
const said = x => typeof x === 'string' && x.trim() !== '';
const unaudited = (audit, lines) => {
  const done = (Array.isArray(audit?.checks) ? audit.checks : []).filter(c => said(c?.did) && said(c?.result));
  const seen = new Set(done.filter(c => c.group === 'works').flatMap(c => c.lines ?? []));
  // A line the owner waived or dropped has no check to run.
  return [...AUDIT_GROUPS.filter(g => !done.some(c => c.group === g)), ...lines.filter(l => !seen.has(l.line) && !l.settled).map(l => `line ${l.line} (no live check in "works")`)];
};
const mergedUnder = (db, id) => db.children(id).some(c => db.runsOf(c.id).some(r => db.pr(r.id)) || mergedUnder(db, c.id));
// The last audit of an outcome, which the next review reads, so it audits again only what was reopened.
const lastAudit = (db, id) => { const e = db.entries(id, 'note').filter(e => e.key.startsWith('audit:')).at(-1); return e ? JSON.parse(e.body.text) : null; };

// An error the review step is sent back for once: `reask` is the instruction its agent reads on the second try.
const reask = (message, text) => Object.assign(new Error(message), { reask: text });
// The fields a review's ticket may carry; the engine sets every other one (id, stage, parent) itself.
const TICKET_FIELDS = ['title', 'body', 'line', 'blockedBy', 'job', 'kind', 'repo', 'roles', 'outcome', 'covered', 'separate', 'again'];
const reviewRedo = e => `The engine could not apply your review: ${String(e?.message ?? e).slice(0, 3000)}. You only judge and plan: do not change files, commit or file tickets yourself; the engine files the tickets of your plan. Send the whole RESULT line again with a corrected verdict and plan. A ticket carries only ${TICKET_FIELDS.join(', ')}.`;

// A review's question that bundles its choices, or that the owner has settled, goes back to the review step (src/choice-rules.mjs);
// with no redo left the step fails.
function refuseChoices(db, ticket, q) {
  const settled = settledFaults(q, answeredAsks(db, ticket));
  const had = asksWhichFixes(q) ? pickedBefore(db, ticket, { own: true }) : null;
  if (had) settled.push(`the owner already picked on ${had.ticket}: ${had.said}`);
  if (settled.length) throw reask(`the review's question was refused: ${settled.join('; ')}`, `${askSettled(q.text, settled)} Send the whole RESULT line again.`);
  const faults = choiceFaults(q, { strict: true });
  if (faults.length) throw reask(`the review's question was refused: ${faults.join('; ')}`, `${askAgain(q.text, faults)} Send the whole RESULT line again.`);
}

// ties: [{ ticket, line }] from the review: each child of this outcome named gets the key of that line in its title, in place of
// any key it had (a flag of none, unknown or several heals). A ticket or line that is not this outcome's is skipped.
function healTies(db, outcome, ties) {
  const lines = db.lines(outcome), mine = new Set(db.children(outcome).map(c => c.id));
  for (const { ticket, line } of Array.isArray(ties) ? ties : []) {
    const key = lines.find(l => l.line === line)?.key;
    if (mine.has(ticket) && key) db.retitle(ticket, withKey(db.ticket(ticket).title, key));
  }
}

// met: the outcome closes, with its gates, and the blocks it holds are released. ask: the question goes on the outcome. more: each ticket
// is made once per run, under the outcome, with its blockers ("#2" is the second new ticket). At the round cap the outcome asks its owner.
async function applyReview(db, run, ticket, outputs, adapters, rules, { rounds = REVIEW_ROUNDS, redo = true } = {}) {
  let r = Object.values(outputs).find(v => v && typeof v === 'object' && v.verdict) ?? {};
  // A filing-only run (the job `filing`, started when an audit's picks wait) files the picks and never judges lines or closes the outcome.
  const only = outputs.filing?.only === true;
  // A review judges work only, never a line that has a proof: the proof check reads it (src/proof-read.mjs). Its
  // entries for such lines are dropped, readings and all, and a whole review writes each one's row from the engine's state.
  // Only its `look` is kept: the minutes to the review's next look, for standing work the outcome gives it on a clock (src/watch.mjs judgedRows).
  const proven = new Set(db.lines(ticket.id).filter(l => l.proof).map(l => l.line));
  const looks = new Map((Array.isArray(r.lines) ? r.lines : []).filter(l => proven.has(l?.line) && Number.isFinite(l.look) && l.look >= 0).map(l => [l.line, l.look]));
  if (!only && Array.isArray(r.lines)) r = { ...r, lines: r.lines.filter(l => !proven.has(l?.line)).map(withoutEmpty) };
  // Lines the completion audit adds (`newLines`), for a finding that fits none: only a whole review that wants more work.
  const newLines = !only && !lineReviewOf(outputs) && r.verdict === 'more' && Array.isArray(r.newLines) ? r.newLines.filter(said) : [];
  if (newLines.length && Array.isArray(r.lines)) { const have = db.lines(ticket.id).length; r = { ...r, lines: r.lines.filter(l => !(l?.line > have)) }; }
  // A wrong answer shape goes back to the review once; the second miss fails the step, which asks the owner.
  const faults = only ? [] : shapeFaults(r, db.lines(ticket.id).length, db.lines(ticket.id), { machines: withEngine(rules.filing?.machines) });
  if (!only && Array.isArray(r.lines) && !lineReviewOf(outputs)) r = { ...r, lines: [...r.lines, ...[...proven].map(line => ({ line, ...(looks.has(line) ? { look: looks.get(line) } : {}) }))] };
  if (faults.length) throw reask(`the review's answer has the wrong shape: ${faults.join('; ')}`, `The engine refused the shape of your answer: ${faults.join('; ')}. Each line without a proof gives "result": met, wait or not met; a wait also gives "next" (minutes until the next look), "value" and "method"; a line not met with no ticket gives "waits". Send the whole RESULT line again.`);
  // A line waived or dropped on an answer that is not the owner's, or that does not exist, is refused (the line would close unchecked).
  const unowned = only ? [] : ownerAnswerFaults(db, ticket.id, r.lines ?? []);
  if (unowned.length) throw reask(`the review named no answer of the owner: ${unowned.join('; ')}`, `The engine refused your waived or dropped lines: ${unowned.join('; ')}. Name the owner's own answer that settles the line, or judge the line met, wait or not met, or ask him when no answer of his covers it. Send the whole RESULT line again.`);
  // A review that names an open part its plan has no ticket for goes back once to add it, with a repository: the engine files nothing
  // from a review's summary (src/build-findings.mjs leftOutParts). A part still left out after that is noted on the outcome.
  const loose = only ? [] : leftOutParts(r);
  if (loose.length) {
    const named = loose.map(p => `"${p.slice(0, 200)}"`).join('; ');
    if (redo && !db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`))) throw reask(`the review names an open part its plan has no ticket for: ${named}`, OPEN_BACK(loose));
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `open-part:${run}`, body: { text: `The review names ${loose.length > 1 ? 'open parts' : 'an open part'} with no ticket in its plan, and was sent back for it once: ${named}`.slice(0, 1500) } });
  }
  // A line about something seen is met only on screenshots of the live app beside the approved mock, one for each state of the
  // mock (src/seen-review.mjs): a met without them goes back; a difference keeps the line open and files its fix ticket.
  if (!only && r.lines?.length) {
    const stored = db.lines(ticket.id), outcomeMock = hasMock(db, ticket);
    const dir = r.lines.some(l => Array.isArray(l?.screens) && l.screens.length) ? (await adapters.agent?.dir?.({ run, ticket })) ?? null : null;
    const seen = seenLineFaults(r, stored, { outcomeMock, kept: image => isRef(image) || !!keep(db, dir, image) });
    if (seen.length) throw reask(`the review's seen line has no comparison with the mock: ${seen.join('; ')}`, SEEN_LINE_BACK(seen));
    const settled = settleSeen(db, dir, r, stored, { outcomeMock, repoOf: n => lastRepoOf(db, ticket.id, n, rules.repos) });
    r = settled.r;
    for (const s of settled.screens) db.addEntry({ ticket: ticket.id, kind: 'note', key: `screens:${run}:${s.line}`, body: { text: `Line ${s.line} beside the approved mock: ${s.screens.length} screenshot${s.screens.length > 1 ? 's' : ''}, ${s.screens.reduce((n, x) => n + x.differences.length, 0)} difference(s).`, line: s.line, screens: s.screens } });
  }
  healTies(db, ticket.id, r.ties);
  // The verdict on each Done-when line, in one transaction: met is refused, and no line written, while one is not met.
  // A line at wait is not missing work: met with a line at wait is a wait.
  let judged = [];
  const now = db.now(), policy = rules.policy ?? DEFAULT_POLICY;
  // A line review judges only the lines its children step named: an answer for another line is left out, and a named line left
  // unjudged goes back once (the line would stay finished and unjudged, and start the same review again).
  // A line with a proof is the proof check's, also when the run names it (it took its proof after the run began): its state stays
  // the engine's and it is never missed. A line review left with no line of its own ends with no question, and the outcome waits
  // for the proof check (one was refused "did not judge line 3" on every try, 2026-12-22).
  const named = only ? null : lineReviewOf(outputs);
  const part = named && new Set([...named].filter(n => !proven.has(n)));
  // The proof lines with a gap: this run files for them and never judges them.
  const gaps = new Set(only ? [] : gapsOf(outputs).map(g => g.line));
  if (named && !part.size && !gaps.size) {
    db.addEntry({ ticket: ticket.id, kind: 'note', key: lineReviewKey(run), body: { text: `Line review of line${named.size > 1 ? 's' : ''} ${[...named].join(', ')}: each has a proof, so the proof check reads ${named.size > 1 ? 'them' : 'it'}.` } });
    return { verdict: 'proof', lines: [], keepOpen: true };
  }
  if (part) {
    const missed = [...part].filter(n => !(r.lines ?? []).some(l => l?.line === n));
    if (missed.length) throw reask(`the line review did not judge line${missed.length > 1 ? 's' : ''} ${missed.join(', ')}`, `This is a line review: judge only line${part.size > 1 ? 's' : ''} ${[...part].join(', ')}, and give a result for each. Send the whole RESULT line again.`);
    r = { ...r, lines: (r.lines ?? []).filter(l => part.has(l.line)) };
    // A ticket for another line of the outcome is kept: the review found work there, and sending it back only to drop it cost a
    // run each time (OSS-2261 was sent back 6 times in 12 hours, 2026-12-12). Only a line the outcome does not have goes back.
    const real = new Set(db.lines(ticket.id).map(l => l.line));
    const off = (r.tickets ?? []).filter(t => ![t.line].flat().some(n => part.has(n) || real.has(n)));
    if (off.length) throw reask('a ticket of the line review serves no line of the outcome', `Each ticket gives "line", the number of one of this outcome's Done-when lines: ${[...real].sort((x, y) => x - y).join(', ')}. Send the whole RESULT line again.`);
    db.addEntry({ ticket: ticket.id, kind: 'note', key: lineReviewKey(run), body: { text: [part.size && `Line review of line${part.size > 1 ? 's' : ''} ${[...part].join(', ')}.`, gaps.size && `Files for line${gaps.size > 1 ? 's' : ''} ${[...gaps].join(', ')}, which the proof check reads.`].filter(Boolean).join(' ') } });
  }
  if (gaps.size) r = gapAnswer(db, run, ticket.id, r, outputs, { redo, judges: part.size > 0, repos: rules.repos });
  // A review never files a ticket that waits on an open pick question: the pick files its own tickets when the owner answers (owner, 2026-12-09:
  // OSS-1950 waited on a Pierless pick and wired the outcome ahead of its column). Such a ticket is left out, and its line waits on the owner.
  const waitsOnPick = t => (t.blockedBy ?? []).some(b => !/^#\d+$/.test(b) && db.openQuestion(b)?.body?.picks?.length);
  const onPick = new Set((r.tickets ?? []).filter(waitsOnPick).flatMap(t => [t.line].flat()));
  if (onPick.size && r.lines) r = { ...r, lines: r.lines.map(l => (onPick.has(l?.line) && l.waits === undefined ? { ...l, waits: 'owner' } : l)) };
  if (!only) {
    let due = [];
    const reverts = [], stillSeen = [];
    // The finding questions open from before the watch grouped by root problem close once, and their findings are grouped again.
    if (Array.isArray(r.seen)) regroupOnce(db, ticket.id, adapters.tracker?.name);
    // A grouping look's groups (the PostHog watcher's group step), put on the findings they name once this look's are kept.
    const groups = Object.values(outputs).flatMap(v => (Array.isArray(v?.groups) ? v.groups : []));
    // The fix tickets this watch filed, read first: a stopped one sets its finding back to new, with the reason (src/watch.mjs).
    const why = await readFixes(db, ticket.id, adapters);
    // A fixed finding that names its merge commit names the version once a release holds it, before this look's findings are kept;
    // a merged fix in no release starts one, and one still in none after a day is asked again with what failed (src/watch.mjs).
    for (const [fp, text] of await releasedFixes(db, ticket.id, t => adapters.githubFor?.(t) ?? adapters.github, policy, now)) why.set(fp, text);
    db.tx(() => {
      // A proof line's state is the engine's, from the check-ins of its proof check (src/proof-watch.mjs lineStates).
      judged = r.lines?.length ? db.judgeLines(ticket.id, run, judgedRows(r, db.lines(ticket.id), now, policy, lineStates(db, ticket.id, now), db.run(run)?.started ?? now)) : db.lines(ticket.id);
      // A line the review found needing proof with none gets the typed proof it gave ("addProof"), written on the engine's line by the
      // one proof writer (src/proof-write.mjs), never as text in the outcome: the next look measures it.
      const adds = (r.lines ?? []).filter(l => l?.addProof !== undefined && db.lines(ticket.id).some(x => x.line === l.line && !x.proof)).map(l => ({ line: l.line, proof: l.addProof }));
      writeProofs(db, ticket.id, adds, { machines: withEngine(rules.filing?.machines), repoInfo: rules.repoInfo });
      for (const l of r.lines ?? []) {
        // An After row: the line then sits under the lines it names on the card (src/after.mjs lineTree).
        const parent = l?.afterRow !== undefined && db.lines(ticket.id).find(x => x.line === l.line && !x.after);
        const withAfter = parent && withAfterRow(db.ticket(ticket.id).body, parent.line, parent.text, readAfterRow(l.afterRow).after ?? []);
        if (withAfter) db.rebody(ticket.id, withAfter);
      }
      if (r.fixOutcome) nameFixOutcome(db, ticket.id, r.fixOutcome.trim());
      if (Array.isArray(r.seen) && r.seen.length) due = recordFindings(db, ticket.id, r.seen, { reverts, stillSeen });
      if (groups.length) putGroups(db, ticket.id, groups);
      if (part) judged = judged.filter(l => part.has(l.line));
      const open = judged.filter(l => l.state !== 'met' && l.state !== 'wait').map(l => l.line);
      if (r.verdict === 'met' && open.length) throw new Error(`the review said met, but ${open.length > 1 ? 'lines' : 'line'} ${open.join(', ')} ${open.length > 1 ? 'are' : 'is'} not met`);
    });
    await tickMet(db, ticket, adapters);
    // A look that reports what it saw confirms each fix whose finding it has not seen on the fix's version for the stop window.
    if (Array.isArray(r.seen)) { noteRan(db, ticket.id, r.ran); await heldFixes(db, ticket.id, adapters, policy, now); }
    // Each finding due a question is asked on its own question ticket under the fix outcome (src/watch.mjs), never on this outcome.
    // A fix after which the finding still shows is reverted, and the finding is asked again; a stopped fix's finding is asked again.
    // A watched fix is never copied: a closed one opens again, an open one is reverted (a placed finding) and goes back to its build behind
    // the revert, or goes back with no revert (no place, or one fix for several findings). After two send-backs the finding is asked again.
    const sent = new Set();
    const back = (items, revertIds) => { for (const fp of backToBuild(db, ticket.id, items, revertIds, adapters.tracker)) sent.add(fp); };
    // A fix the engine ended is opened again with no revert; a fix sent back twice is asked again; any other fix is reverted, as before.
    const toRevert = reverts.filter(v => { const t = db.ticket(v.fix), why = endOf(db, v.fix)?.body?.read?.reason; return t && why !== 'confirmed' && why !== 'unconfirmed' && (ended(t) || roundOf(db, v.fix) < 2); });
    const made = await revertFixes(db, ticket.id, toRevert, adapters);
    for (const v of made) why.set(v.fingerprint, `The fix ${v.fix} did not hold: ${v.id} reverts it, with no merge question.${v.state ? ` It still shows on ${v.state}, a version that holds the fix.` : ''}`);
    back(reverts, new Map(made.map(v => [v.fingerprint, v.id])));
    back(stillSeen);
    await reportStillSeen(db, ticket.id, stillSeen.filter(x => !sent.has(x.fingerprint)), adapters);
    for (const fp of sent) why.delete(fp);
    await askFindings(db, ticket.id, [...due, ...why.keys()].filter(fp => !sent.has(fp)), adapters, rules, why);
    // Each proof line's mark, from its check-ins and its lock (src/proof-watch.mjs).
    await proveLines(db, ticket.id);
  }
  // The line states decide between met, more and wait: a line not met files work, and only for lines not at wait; ask and files stay.
  // A proof line at wait whose latest check-in misses its target (or has none) still takes the review's tickets: the check-ins show
  // its work is missing. A line that waits for a date, a merge, the owner or another line drops them.
  const all = db.lines(ticket.id);
  const short = l => {
    const s = all.find(x => x.line === l.line);
    if (!s?.proof || l.waits) return false;
    const last = db.checkIns(ticket.id, l.line).map(checkInOf).filter(c => c?.kind === 'value').at(-1);
    return !last || !meets(s.proof.target, valueOf(s.proof.target, last.value));
  };
  const waiting = judged.filter(l => l.state === 'wait'), atWait = new Set(waiting.filter(l => !short(l) && !gaps.has(l.line)).map(l => l.line));
  const onWait = t => { const ls = [t.line].flat().filter(Number.isInteger); return ls.length > 0 && ls.every(n => atWait.has(n)); };
  if (waiting.length && ['met', 'more', 'wait'].includes(r.verdict)) {
    const tickets = (r.tickets ?? []).filter(t => !onWait(t));
    const notMet = judged.some(l => l.state === 'not met');
    r = { ...r, tickets, verdict: notMet || (r.verdict === 'more' && tickets.length) ? 'more' : 'wait' };
  }
  // A wait whose last waiting line the engine found met (its proof readings meet the rule) is met.
  if (r.verdict === 'wait' && judged.length && judged.every(l => l.state === 'met')) r = { ...r, verdict: 'met' };
  const whole = !only && !part;
  // Lines read met on merged pull requests alone once closed an outcome whose live data was bad: merged work needs the audit. An
  // audit that a met verdict is refused for is not kept, so the next review never reads it as done.
  const missed = whole && r.verdict === 'met' && mergedUnder(db, ticket.id) ? unaudited(r.audit, db.lines(ticket.id)) : []; // at any depth: a child outcome may never have been audited
  if (whole && !missed.length && r.audit && typeof r.audit === 'object') db.addEntry({ ticket: ticket.id, kind: 'note', key: `audit:${run}`, body: { text: JSON.stringify(r.audit) } });
  // files: the review's own agent session decided a shape (src/filing.mjs): `files` holds plan trees, each filed under this outcome
  // through fileTree. An item with no children is a request: the deterministic fallback files it as one outcome. A plan the schema
  // or the rules refuse goes back to the review step once (a re-ask); after that the fallback files it. The owner's picked findings
  // that wait (a `pick` entry on an audit under this outcome) are filed by the plan, or by the fallback when the review gave none.
  let pending = pendingPicks(db, ticket.id);
  // A filing-only run files the batch its context listed: a pick answered while it runs waits for the next run.
  if (only) { const batch = new Set((outputs.filing.picks ?? []).map(p => `${p.ticket}:${p.round}`)); pending = pending.filter(p => batch.has(`${p.ticket}:${p.round}`)); }
  if (only || r.verdict === 'files' || (pending.length && r.verdict !== 'ask')) {
    const seen = outputs.filing?.candidates?.map(c => c.id);
    const asked = db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`));
    const items = r.verdict === 'files' ? r.files ?? [] : [];
    if (r.verdict === 'files' && !items.length && !pending.length && !only) throw reask('the review gave verdict files with no files', 'Your verdict was files, but `files` was empty. Give at least one plan (a title, a goal, Done-when lines and children), or another verdict.');
    const plans = [];
    for (const [i, f] of items.entries()) {
      const errors = f?.children?.length ? planErrors(f, { machines: withEngine(rules.filing?.machines), repoInfo: rules.repoInfo }) : [];
      if (errors.length && !asked) throw reask(`the filing plan is invalid: ${errors.join('; ')}`, `The engine refused your filing plan: ${errors.join('; ')}. Send the whole RESULT line again with a valid plan (schemas/plan.json: title, goal, lines, line, repo, reuse, children; a leaf has title, body, done, repo, line, needs).`);
      plans.push({ plan: f?.children?.length && !errors.length ? f : itemPlan(f), line: f?.line, answer: f?.answer ?? null, i, ok: !errors.length });
    }
    // Every picked finding must be accounted for: covered by a ticket (`covers`), left out (`skipped`) or asked about (`ask`). A plan
    // that uses `covers` and leaves a pick out is sent back once; after that the fallback files the missing ones.
    const owed = pending.flatMap(p => p.findings.map(f => f.key));
    const accounted = new Set(plans.filter(x => x.ok).flatMap(x => [...accountedKeys(x.plan)]));
    const missing = plans.some(x => x.ok && usesCovers(x.plan)) ? owed.filter(k => !accounted.has(k)) : [];
    if (missing.length && !asked) throw reask(`the plan leaves out picked findings: ${missing.join(', ')}`, `Your plan does not account for these picked findings: ${missing.join(', ')}. Cover each in a ticket's \`covers\`, list it in \`skipped\` (with why), or ask about it in \`ask\`. Send the whole RESULT line again.`);
    // A question in the plan is checked before anything is filed, so a refused one leaves no half-filed plan.
    for (const x of plans) if (x.ok && x.plan.ask) refuseChoices(db, ticket.id, x.plan.ask);
    const filed = [], refused = [];
    // A plan for the owner's picks (a filing-only run, or a plan that accounts for a pick) is the fixing goal: it sits BESIDE this
    // outcome, extends the fix outcome an earlier filing made, and files approved work.
    const owedSet = new Set(owed), names = namesOf(pending);
    const raiseAsks = async () => { for (const { plan, i, ok } of plans) {
      if (!ok || !plan.ask) continue;
      const key = `asked:${run}:${i}`;
      if (db.entries(ticket.id, 'note').some(e => e.key === key)) continue;
      await raise(db, ticket.id, { need: { kind: 'ticket' }, ...split({ text: plan.ask.text, body: plan.ask.body }), choices: plan.ask.choices ?? [], suggestion: plan.ask.suggestion, evidence: plan.ask.evidence, multi: plan.ask.multi === true, class: 'other' }, adapters, rules);
      db.addEntry({ ticket: ticket.id, kind: 'note', key, body: { text: `Asked the owner instead of filing: ${(plan.ask.covers ?? []).join(', ') || plan.ask.text.slice(0, 80)}` } });
    } };
    const target = picksTarget(rules, db, ticket.id, pending);
    if (target.under) {
      // Only an open outcome takes them (src/filing.mjs picksHolder): the holder, a done holder outcome opened again, or the nearest
      // open outcome above. None: the picks are marked refused with the reason on the holder and the audit, so no run tries again.
      const at = picksHolder(db, ticket.id, { parentJob: adapters.tracker?.parentJob ?? 'review' });
      if (at.refused) return refusePicks(db, adapters, ticket.id, pending, at.refused);
      if (at.reopen) db.reopenDone(at.id, adapters.tracker?.name, { by: 'engine' });
      // Moved up: the lines the picks name are the holder's, so they serve the fix line of the outcome that takes them.
      const picksAt = at.moved ? pending.map(({ line: _l, ...p }) => ({ ...p, findings: p.findings.map(({ line: _f, ...f }) => f) })) : pending;
      const line = at.moved ? await fixLineOf(db, adapters, at.id) : target.line ?? (pending.length ? await fixLineOf(db, adapters, ticket.id) : null);
      if (at.moved) db.addEntry({ ticket: ticket.id, kind: 'note', key: `picks-up:${run}`, body: { text: `The picks are filed under ${at.id}, the nearest open outcome: ${ticket.id} is no open outcome.` } });
      return (await raiseAsks(), filePicksHere({ db, adapters, rules, ticket: db.ticket(at.id), run, plans, pending: picksAt, missing, owedSet, line, seen }));
    }
    const picksOpts = { beside: target.beside, approved: true };
    const fixLine = target.inside && !target.into && pending.length ? await fixLineOf(db, adapters, ticket.id) : null;
    const titled = plan => (target.title ? { ...plan, title: target.title } : plan);
    for (const x of plans) x.picks = x.ok && (only || [...accountedKeys(x.plan)].some(k => owedSet.has(k)));
    for (const x of plans) if (x.picks) x.plan = titled(namePicksPlan(x.plan, { sourceTitle: ticket.title ?? ticket.id, names }));
    // A pick is filed once: a plan keeps the repository and the whole text of the picks it covers, and a plan whose picks a ticket
    // already covers files nothing (the other way round, the fallback below skips what a plan served).
    const covered = coveredKeys(db), every = pending.flatMap(p => p.findings);
    for (const x of plans) if (x.picks) {
      x.plan = wholePlan(x.plan, every);
      const keys = [...accountedKeys(x.plan)];
      if (keys.length && keys.every(k => covered.has(k))) x.served = true;
    }
    for (const { plan, line, answer, i, picks, served } of plans) {
      if (served) continue;
      const x = await fileTree(db, adapters, rules, { key: `outcome:${run}:${i}`, parent: ticket.id, source: ticket.id, plan, answer, line, candidates: seen, ...(picks ? { ...picksOpts, into: picksTarget(rules, db, ticket.id).into, line: fixLine } : {}) });
      filed.push(x); refused.push(...x.refused);
    }
    // An owner's choice inside a finding is a question on this outcome, never a ticket.
    await raiseAsks();
    // A pick the plan left out (after the re-ask) is filed by the fallback.
    if (missing.length) {
      const left = pending.flatMap(p => p.findings.filter(f => missing.includes(f.key) && !covered.has(f.key)));
      if (left.length) filed.push(await fileTree(db, adapters, rules, { key: `outcome:${run}:rest`, parent: ticket.id, source: ticket.id, plan: titled(picksPlan({ auditTitle: ticket.title ?? ticket.id, sourceTitle: ticket.title ?? ticket.id, findings: left, names, prefs: preferencesFor(rules, db, ticket, ['review', 'audit-pick']) })), candidates: seen, ...picksOpts, into: picksTarget(rules, db, ticket.id).into, line: fixLine }));
    }
    // The owner's picks: marked filed by the plan's first outcome, or filed by the fallback (per the audit-pick preference) when the review gave no plan. Never dropped.
    // Only a plan of the review stands for several picks: a pick the fallback files never stands for the next one.
    const planned = plans[0]?.plan, plannedHead = planned ? filed[0]?.head : undefined;
    for (const p of pending) {
      if (pickFiled(db, p.ticket, p.round)) continue;
      const first = pickNeedKey(p.ticket, p.round), key = db.entries(p.ticket, 'need').some(n => n.key === first) ? `${first}:again` : first;
      let head = plannedHead, plan = planned;
      const fresh = p.findings.filter(f => !covered.has(f.key));
      if (!head && !fresh.length) { head = covered.get(String(p.findings[0]?.key)) ?? ticket.id; plan = { covered: true }; }
      else if (!head) {
        plan = titled(picksPlan({ auditTitle: p.title ?? p.ticket, sourceTitle: ticket.title ?? ticket.id, findings: fresh, names, prefs: preferencesFor(rules, db, ticket, ['review', 'audit-pick']) }));
        const x = await fileTree(db, adapters, rules, { key: `pick:${p.ticket}:${p.round}`, parent: ticket.id, source: p.ticket, answer: p.answer, plan, candidates: seen, need: false, ...picksOpts, into: picksTarget(rules, db, ticket.id).into, line: fixLine });
        filed.push(x); head = x.head;
        // The link from this source to the outcome, so the next pick extends it.
        db.addEntry({ ticket: ticket.id, kind: 'need', key: `need:fix:${ticket.id}:${head}`, body: { kind: 'new-outcome', title: db.ticket(head)?.title ?? '', source: ticket.id, answer: null, outcome: head, plan } });
      }
      db.addEntry({ ticket: p.ticket, kind: 'need', key, body: { kind: 'new-outcome', title: db.ticket(head)?.title ?? '', source: p.ticket, answer: p.answer ?? null, outcome: head, plan } });
    }
    return { verdict: 'files', filed: filed.map(x => x.head), made: filed.flatMap(x => x.all), keepOpen: true, ...(refused.length ? { refused } : {}) };
  }
  // A review's ticket that lists picked finding keys (`covers`) already filed under this outcome is not filed again.
  if (r.verdict === 'more' && r.tickets?.length) {
    const filed = filedKeys(db, ticket.id), dup = r.tickets.filter(t => t.covers?.length && t.covers.every(k => filed.some(f => f.key === String(k))));
    if (dup.length) {
      db.addEntry({ ticket: ticket.id, kind: 'note', key: `pickdup:${run}`, body: { text: `Not filed again, because a ticket under this outcome already covers its picked findings: ${dup.map(t => t.title).join('; ').slice(0, 400)}` } });
      r = { ...r, tickets: r.tickets.filter(t => !dup.includes(t)) };
      if (!r.tickets.length) return { verdict: 'more', made: [], keepOpen: true };
    }
  }
  // A line review never closes the outcome: its met lines are ticked above, and the whole review closes it.
  if (r.verdict === 'met' && part) return { verdict: 'lines', lines: [...part], keepOpen: true };
  if (r.verdict === 'met') {
    if (missed.length) throw reask(`the review said met with no completion audit of: ${missed.join(', ')}`, `This outcome merged work, so met needs the completion audit (see "Completion audit" in your instructions). Missing checks for: ${missed.join(', ')}. Run them, file what they find with verdict more, or send the whole RESULT line again with "audit".`);
    const { gates, released } = await closeOutcome(db, ticket, adapters.tracker?.name);
    return { verdict: 'met', closed: gates, released };
  }
  if (r.verdict === 'ask') {
    const q = r.question ?? {};
    refuseChoices(db, ticket.id, { ...q, text: q.text ?? r.result, report: [q.attachments, r.attachments].flat().some(isDocument) });
    // The files the question carries (a report, pictures) are kept now: the run's folder goes when the run ends.
    const named = [...new Set([q.attachments, r.attachments].flat().filter(f => typeof f === 'string' && f))];
    const dir = named.length ? (await adapters.agent?.dir?.({ run, ticket })) ?? process.cwd() : null;
    const read = named.map(f => [f, isDocument(f) ? keepDocument(db, dir, f) : keep(db, dir, f)]);
    const missing = read.filter(([f, a]) => isDocument(f) && !a).map(([f]) => f);
    if (missing.length) throw reask(`the review's report is not there: ${missing.join(', ')}`, `${lostDocument(missing)} Send the whole RESULT line again.`);
    const attachments = read.map(([, a]) => a).filter(Boolean);
    // A page the review asks about is kept with its local files; one that cannot be kept goes back once, by name.
    let page = null;
    if (q.page?.path) {
      const got = keepPage(db, dir ?? (await adapters.agent?.dir?.({ run, ticket })) ?? process.cwd(), q.page);
      if (got.faults) throw reask(`the review's page cannot be kept`, `${PAGE_BACK(got.faults, PAGE_BYTES)} Send the whole RESULT line again.`);
      page = got.page;
    }
    // A preview comes from the repository's own settings: one with none goes back once, as in a build's question.
    const once = !db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`));
    const noPreview = q.preview ? previewLack(rules.repoInfo, ticket.repo) : null;
    if (noPreview && once) throw reask(`the review's preview cannot start`, `${noPreview} Your question was: ${String(q.text ?? r.result).slice(0, 1500)} Send the whole RESULT line again.`);
    const preview = q.preview?.commit && !noPreview ? { commit: q.preview.commit } : null;
    const aboutPage = once ? pageLack({ text: q.text ?? r.result, body: q.body, choices: q.choices, page, preview }, { html: false }) : [];
    if (aboutPage.length) throw reask(`the review's question names no page to open`, `${PAGE_ASK(aboutPage, q.text ?? r.result)} Send the whole RESULT line again.`);
    const unapplied = reportFaults(q, attachments.filter(a => isDocument(a.name)).length);
    if (unapplied.length && !db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`)))
      throw reask(`the review's report offers no way to apply it`, `${askAgain(q.text ?? r.result, unapplied)} Send the whole RESULT line again.`);
    // A title that is too long or is no question goes back once; after that it is split at a sentence.
    const long = [...titleFaults(q.text ?? r.result), ...readingFaults({ text: q.text ?? r.result, body: q.body })];
    if (long.length && !db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`)))
      throw reask(`the review's question was refused: ${long.join('; ')}`, `${ASK_TITLE(long).replace('"result"', '"question.text"').replace('"body"', '"question.body"')} Your question was: ${String(q.text ?? r.result).slice(0, 1500)}`);
    await raise(db, ticket.id, { need: { kind: 'ticket' }, ...split({ text: q.text ?? r.result, body: q.body }), choices: q.choices ?? [], multi: q.multi === true, class: q.class, suggestion: q.suggestion ?? null, evidence: q.evidence ?? null, commands: q.commands, change: q.change ?? null, ...(attachments.length ? { attachments } : {}), ...(page ? { page } : {}), ...(preview ? { preview } : {}) }, adapters, rules);
    return { verdict: 'ask', keepOpen: true };
  }
  if (r.verdict === 'wait') return watchLook(db, run, ticket, judged, now, adapters, rules);
  if (r.verdict !== 'more') throw reask('the review gave no verdict: met, more, ask, files or wait', 'Your RESULT had no verdict. End with a verdict of met, more, ask, files or wait.');
  // A review files its fix tickets only on an outcome that passes the filing check: each Done-when line not met has a session ticket.
  // An engine ticket never fills an empty line (src/filing-check.mjs), so on a half-filed outcome the review files nothing, and the
  // router holds the outcome until a session files the line (src/router.mjs holdReason). The owner's picks and a plan a session
  // shaped (verdict files, above) are not the engine's fixes.
  // A line this review adds is not one of them: its tickets are filed below.
  const newTitles = new Set(newLines.map(l => l.trim().split('\n')[0].trim()));
  const empty = unservedLines(db.lines(ticket.id).filter(l => !newTitles.has(l.text)), db.children(ticket.id));
  if (empty.length) {
    const s = empty.length > 1;
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `unfiled:${run}`, body: { text: `No ticket filed: this outcome is not fully filed. Line${s ? 's' : ''} ${empty.join(', ')} ${s ? 'have' : 'has'} no session ticket, and the engine never files ${s ? 'their' : 'its'} first work.` } });
    return { verdict: 'more', made: [], keepOpen: true };
  }
  // A review that wants more work and names no ticket does not fail: each line it found not met becomes one ticket, from the review's
  // own value and evidence for it, and serves that line. Its lines decide when none is not met: a line at wait is a wait, and a line
  // review whose lines are all met ticks them (its "more" was about other lines, whose open tickets are not its work). Only a whole
  // review with every line met and no ticket named leaves the owner to say what is missing.
  if (!r.tickets?.length) {
    const unmet = judged.filter(l => l.state !== 'met' && l.state !== 'wait');
    if (!unmet.length && judged.some(l => l.state === 'wait')) return watchLook(db, run, ticket, judged, now, adapters, rules);
    if (!unmet.length && part) return { verdict: 'lines', lines: [...part], keepOpen: true };
    // Sent back once first: a line that waits on work outside this outcome (another outcome's ticket, a running proof) is a wait,
    // not "more" (8 outcomes asked the owner this in 48 hours, and each answer was Review again, 2026-12-12).
    if (!unmet.length && redo && !db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`)))
      throw reask('the review said more with no ticket and every line met', 'Your verdict is "more" but you named no ticket, and every line you judged is met. A line that still waits on work outside this outcome (a ticket of another outcome, a running proof) is "wait", with "next", "value" and "method"; a line that needs new work is "not met" with a ticket. When every line holds, the verdict is met. Send the whole RESULT line again.');
    if (!unmet.length) {
      await raise(db, ticket.id, { need: { kind: 'ticket' }, quoted: true, text: 'Review this outcome again?', body: `The review says more work is needed but names none, and every Done-when line reads met. It said: ${String(r.result ?? '').slice(0, 600)}`,
        choices: [{ label: 'Review again', description: 'One more review run. No ticket is filed until it names one.' }], suggestion: 'Review again', evidence: ['the review gave verdict more with no ticket and no line open'] }, adapters, rules);
      return { verdict: 'ask', keepOpen: true };
    }
    // A review that says more with no ticket is asked once for them before the engine files a bare one (OSS-4227 was filed empty
    // after a review's tickets were lost, 2026-12-23).
    if (redo && !db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`)))
      throw reask('the review said more with no ticket', `Your verdict is "more" but you named no ticket. Send the whole RESULT line again with every ticket of your plan in "tickets": each one with a title and a body that names the work.`);
    // A line an open child already serves gets no second ticket: its work is on the way. With every unmet line served, the review
    // waits for that work (OSS-2399 filed a fresh ticket for lines whose tickets were still running, 2026-12-12).
    const busy = new Set(db.children(ticket.id).filter(k => k.kind !== 'gate' && !CLOSED_STAGE.includes(k.stage)).flatMap(k => [k.line].flat()));
    const todo = untried(db, ticket.id, run, unmet.filter(l => !busy.has(l.line)));
    if (!todo.length) return { verdict: 'more', made: [], keepOpen: true };
    r = { ...r, tickets: todo.map(l => lineTicket(l, lastRepoOf(db, ticket.id, l.line, rules.repos), String(r.result ?? '').slice(0, 600),
      db.children(ticket.id).filter(k => k.stage === 'done' && k.kind !== 'gate' && [k.line].flat().includes(l.line)).map(k => k.id))) };
  }
  const made = db.entries(ticket.id, 'made').some(e => e.key.startsWith(`made:${run}:`));
  // The owner refused more rounds: write no ticket, and end the run done so the outcome does not start the review again.
  if (!made && capDecision(db, ticket.id) === 'Stop') return { verdict: 'stopped' };
  // The round cap: a line review counts per line, for the lines its new tickets serve; the whole review has its own count.
  const served = part ? [...new Set(r.tickets.flatMap(t => [t.line].flat().filter(n => part.has(n) || gaps.has(n))))] : [null];
  const worn = served.filter(n => reviewRounds(db, ticket.id, run, n) >= rounds);
  if (!made && worn.length) {
    const next = r.tickets.map(t => t.title).filter(Boolean).slice(0, 5).join('; ');
    const who = worn.includes(null) ? 'This outcome has' : `Done-when line${worn.length > 1 ? 's' : ''} ${worn.join(', ')} of this outcome ${worn.length > 1 ? 'have' : 'has'}`;
    await raise(db, ticket.id, { need: { kind: 'ticket' }, ...titleBody(`${who} had ${rounds} review rounds and ${worn.length > 1 ? 'are' : 'is'} not met yet. The review wants more work: ${next}. Go on with more rounds, or stop?`, 'Go on with more review rounds, or stop?'),
      choices: [{ label: 'Go on', description: 'The wanted work is filed and the review rounds count again from zero.' }, { label: 'Stop', description: 'No more tickets are filed. The review run ends.' }], suggestion: 'Go on', evidence: [`${rounds} review rounds`, `work it wants next: ${next}`], cap: true }, adapters, rules);
    return { verdict: 'ask', capped: rounds, keepOpen: true };
  }
  const left = r.tickets.filter(waitsOnPick);
  if (left.length) db.addEntry({ ticket: ticket.id, kind: 'note', key: `pickwait:${run}`, body: { text: `Not filed, because it waits on an owner pick that is still open: ${left.map(t => t.title).join('; ').slice(0, 400)}` } });
  // A child filed while this review ran was not judged: filing on the old tree makes a second ticket for the same work.
  const judgedKids = outputs.children && new Set(outputs.children.map(c => c.id));
  if (judgedKids && db.children(ticket.id).some(c => c.kind !== 'gate' && !judgedKids.has(c.id))) {
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `stale:${run}`, body: { text: 'No ticket filed: tickets were added while this review ran. The next review judges them too.' } });
    return { verdict: 'more', made: [], keepOpen: true };
  }
  // The filing check: a line judged not met that no ticket of this review and no open child serves, and that gives no wait reason,
  // was missed by the filing. It goes back once; on the second miss the engine files its ticket.
  const open = db.children(ticket.id).filter(k => k.kind !== 'gate' && !CLOSED_STAGE.includes(k.stage));
  const serves = n => [...r.tickets, ...open].some(t => [t.line].flat().includes(n));
  const unfiled = judged.filter(l => l.state === 'not met' && l.waits == null && !serves(l.line));
  if (unfiled.length) {
    const n = unfiled.map(l => l.line), s = n.length > 1;
    if (!db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`)))
      throw reask(`line${s ? 's' : ''} ${n.join(', ')} ${s ? 'are' : 'is'} not met with no ticket and no reason`, `Line${s ? 's' : ''} ${n.join(', ')} ${s ? 'are' : 'is'} not met and ${s ? 'have' : 'has'} no ticket and no reason. Write a ticket for each, or give it "waits": the numbers of the other lines it waits on, or "owner" when it waits on a pick or an answer of the owner. Send the whole RESULT line again.`);
    // Its repository: the one the line's own tickets used last (the agent of that ticket may move it), so a line over several
    // repositories never sends the review back for a ticket only the engine wrote (OSS-2399 looped on this, 2026-12-12).
    r = { ...r, tickets: [...r.tickets, ...untried(db, ticket.id, run, unfiled).map(l => lineTicket(l, lastRepoOf(db, ticket.id, l.line, rules.repos)))] };
  }
  // A ticket the review files for a line and gives no repository takes the one that line's own tickets used last, so a review over
  // several repositories is not sent back, and then held for the owner, for a repository its line already shows (OSS-2261, 2026-12-12).
  if (rules.repos?.length) r = { ...r, tickets: r.tickets.map(t => {
    if (t.repo || t.kind === 'gate' || t.line == null) return t;
    const repo = [t.line].flat().map(n => lastRepoOf(db, ticket.id, n, rules.repos)).find(Boolean);
    return repo ? { ...t, repo } : t;
  }) };
  const kept = r.tickets.filter(t => !waitsOnPick(t));
  // Every work ticket it files must have a repository the engine can name: an outcome over several repositories
  // has none to lend, and a ticket filed with none never starts and comes back to the owner as a question. So the review names it.
  if (rules.repos?.length) {
    const outcomeJob = adapters.tracker?.parentJob ?? 'review', lent = adapters.tracker?.repoFallback?.(ticket.id) ?? null;
    const kids = db.children(ticket.id);
    // A ticket the engine wrote itself (`auto`) is never sent back: the agent cannot change it. With no repository it is filed, and the
    // repository question (src/unstick.mjs) asks once.
    const bare = kept.map((t, i) => [t, i + 1]).filter(([t]) => t.kind !== 'gate' && !t.auto && (t.job ?? adapters.tracker?.defaultJob ?? 'build') !== outcomeJob
      && !(rules.repos.includes(t.repo) || repoFrom({ body: t.body, line: t.line }, ticket, kids, rules.repos) || lent));
    if (bare.length) throw reask(`${bare.length} new ticket${bare.length > 1 ? 's name' : ' names'} no repository`,
      `This outcome has no repository of its own, so each ticket you file needs "repo". Ticket${bare.length > 1 ? 's' : ''} ${bare.map(([, n]) => n).join(', ')} ${bare.length > 1 ? 'have' : 'has'} none. Give each one "repo", one of: ${rules.repos.join(', ')}. Split a ticket that needs two.`);
  }
  // The fewest tickets that cover the gap: a plan that splits one line in one repository, or repeats closed work, with no word on why goes back once.
  const doubts = redo && !db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`)) ? [...splitFaults(kept, ticket.repo), ...repeatFaults(kept, db.children(ticket.id))] : [];
  if (doubts.length) throw reask(`the plan has more tickets than the gap needs: ${doubts.map(d => d.short).join('; ')}`, `${doubts.map(d => d.text).join(' ')} File the fewest tickets that cover the whole gap: one for each root cause. Send the whole RESULT line again.`);
  // A ticket blocked by work of an outcome that already waits on this one would make the two wait on each other (src/ring.mjs): the
  // step belongs to that later outcome, with the Done-when line it serves (2026-12-19: a review kept filing it here
  // until the lines were rewritten by hand). Sent back once; on the second miss the engine files it there itself.
  const moves = kept.map((t, i) => [i + 1, t, laterOutcome(db, ticket.id, t)]).filter(([, t, o]) => o && t.outcome !== o);
  if (moves.length) {
    if (!db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`)))
      throw reask(`${moves.length} new ticket${moves.length > 1 ? 's wait' : ' waits'} on a later outcome that waits on this one`, `${moves.map(([n, t, o]) => `Ticket ${n} ("${String(t.title).slice(0, 80)}") waits on work of ${o}, and ${o} already waits on this outcome, so the two would wait on each other.`).join(' ')} File each under that later outcome: give it "outcome": the id named, and its Done-when line moves there with it. Send the whole RESULT line again.`);
    const to = new Map(moves.map(([, t, o]) => [t, o]));
    r = { ...r, tickets: r.tickets.map(t => (to.has(t) ? { ...t, outcome: to.get(t) } : t)) };
  }
  // The lines the audit added go on the outcome now, when their tickets are filed. Each needs one: a line with no ticket of a
  // session is never started, so these tickets count as the filing of their line, as a plan's tickets do.
  const fresh = new Set();
  if (newTitles.size) {
    const body = db.ticket(ticket.id).body, had = doneWhenDetail(body).map(l => l.text);
    const add = newLines.filter(l => !had.includes(l.trim().split('\n')[0].trim()));
    const all = [...had, ...add.map(l => l.trim().split('\n')[0].trim())];
    all.forEach((title, i) => { if (newTitles.has(title)) fresh.add(i + 1); });
    const bare = [...fresh].filter(n => !kept.some(t => [t.line].flat().includes(n)));
    if (bare.length) throw reask(`new line${bare.length > 1 ? 's' : ''} ${bare.join(', ')} ${bare.length > 1 ? 'have' : 'has'} no ticket`, `Each line in "newLines" is numbered after the last line and needs a ticket that gives that number: none does for ${bare.join(', ')}. Send the whole RESULT line again.`);
    await addLines(db, adapters, ticket.id, add);
  }
  const ids = [], at = new Map(), gone = [];
  for (const [i, t] of r.tickets.entries()) {
    if (waitsOnPick(t)) continue;
    const blockers = (t.blockedBy ?? []).map(b => (/^#\d+$/.test(b) ? at.get(Number(b.slice(1)) - 1) : b)).filter(Boolean);
    const later = laterHead(db, ticket.id, t.outcome);
    // One cause, one ticket (src/fixes.mjs coveredBy): a fix that an open build ticket of the whole outcome already covers (the
    // review names it in `covered`, or its title is a near-copy) is not filed again under another line. That ticket takes the line.
    const plain = !later && !t.kind && !t.roles?.length && t.line != null && ![t.line].flat().some(n => fresh.has(n)) && !db.entries(ticket.id, 'made').some(e => e.key === `made:${run}:${i}`);
    const had = plain ? coveredBy(db, ticket.id, t) : null, on = had ? [t.line].flat().map(n => linkLine(db, ticket.id, had, n)) : [];
    if (on.length && on.every(Boolean)) {
      db.addEntry({ ticket: ticket.id, kind: 'note', key: `covered:${run}:${i}`, body: { text: `Not filed: "${String(t.title).slice(0, 120)}". ${had} is open in this outcome and already covers the cause, so line ${[t.line].flat().join(', ')} is linked to ${on[0]}.` } });
      at.set(i, had);
      continue;
    }
    const moved = later ? await moveLine(db, adapters, ticket.id, later, t.line) : null;
    if (moved) gone.push(moved.from);
    const id = await fileChild(db, adapters, ticket.id, { title: moved?.key ? withKey(t.title, moved.key) : t.title, body: withReasons(t), blockers, job: t.job ?? adapters.tracker?.defaultJob ?? 'build', ...(t.kind ? { kind: t.kind } : {}), ...(t.repo ? { repo: t.repo } : {}), ...(t.roles?.length ? { roles: t.roles } : {}), line: later ? moved?.line ?? null : t.line ?? null, key: `made:${run}:${i}`, ...([t.line].flat().some(n => fresh.has(n)) ? { session: true } : {}), ...(later ? { under: later } : {}) });
    if (later) db.addEntry({ ticket: ticket.id, kind: 'note', key: `later:${run}:${i}`, body: { text: `Filed ${id} under ${later}, which waits on this outcome${moved ? `, and moved the line "${moved.from.text}" there` : ''}.` } });
    if (t.covers?.length && !db.entries(id, 'covers').length) db.addEntry({ ticket: id, kind: 'covers', key: `covers:${id}`, body: { keys: t.covers.map(String), source: ticket.id } });
    at.set(i, id); ids.push(id);
  }
  // A moved line leaves this outcome once no open ticket here serves it; the last line stays, so the outcome keeps a Done-when list.
  for (const l of gone) {
    const now_ = db.lines(ticket.id), n = now_.find(x => x.text === l.text)?.line;
    if (!n || now_.length < 2 || db.children(ticket.id).some(k => k.kind !== 'gate' && !CLOSED_STAGE.includes(k.stage) && [k.line].flat().includes(n))) continue;
    const body = withoutLine(db.ticket(ticket.id).body, n, l.text);
    if (body !== null) db.rebody(ticket.id, body);
  }
  return { verdict: 'more', made: ids, keepOpen: true };
}

// The tickets of a plan that serve one line in one repository beside an earlier one of the plan, with no `separate`: the reason they
// cannot be one ticket. A ticket the engine wrote, a gate and one an open ticket covers are left out.
function splitFaults(tickets, lent = null) {
  const first = new Map(), out = [];
  for (const [i, t] of tickets.entries()) {
    if (t.kind === 'gate' || t.auto || t.covered || t.line == null) continue;
    const at = [t.line].flat().map(n => `${t.outcome ?? ''}|${t.repo ?? lent ?? ''}|${n}`), hit = at.find(k => first.has(k));
    for (const k of at) if (!first.has(k)) first.set(k, i);
    if (hit && !said(t.separate)) out.push({ short: `tickets ${first.get(hit) + 1} and ${i + 1} serve one line in one repository`,
      text: `Tickets ${first.get(hit) + 1} and ${i + 1} ("${String(t.title).slice(0, 80)}") serve line ${hit.split('|').pop()} in one repository. Make them one ticket, or give ticket ${i + 1} "separate": the reason its work must be on its own.` });
  }
  return out;
}
// The tickets of a plan whose title or Done when equals one already closed under the outcome, with no `again`: what is different now.
function repeatFaults(tickets, kids) {
  const flat = s => withKey(s, null).toLowerCase().replace(/[.;]+$/, '').trim(), done = b => doneWhenDetail(b).map(l => flat(l.text)).sort().join('\n');
  const over = kids.filter(k => k.kind !== 'gate' && ended(k));
  return tickets.flatMap((t, i) => {
    if (t.kind === 'gate' || t.auto || t.covered || said(t.again)) return [];
    const old = over.find(k => (flat(t.title) && flat(k.title) === flat(t.title)) || (done(t.body) && done(k.body) === done(t.body)));
    return old ? [{ short: `ticket ${i + 1} repeats ${old.id}`, text: `Ticket ${i + 1} ("${String(t.title).slice(0, 80)}") has the title or the Done when of ${old.id}, which is already closed under this outcome. Read how it ended, then leave this ticket out or give it "again": what is different this time.` }] : [];
  });
}
// A filed ticket's text, with the two reasons of the plan above it, so its build and the next review read them.
const withReasons = t => [said(t.again) && `What is different this time: ${t.again.trim()}`, said(t.separate) && `Why this is a ticket of its own: ${t.separate.trim()}`, t.body].filter(Boolean).join('\n\n') || null;

// The later outcome a review's ticket belongs to: the one that holds a blocker it names, when that outcome already waits on this one
// (src/ring.mjs ringOf). Null when no blocker rings, or the ring runs through this outcome's own tree.
function laterOutcome(db, outcome, t) {
  const all = [...db.tickets(), { id: '\0new', parent: outcome, blockers: [], stage: 'new' }];
  for (const b of (t.blockedBy ?? []).filter(x => !/^#\d+$/.test(x))) {
    if (!ringOf(all, '\0new', b)) continue;
    const o = db.children(b).some(c => c.kind !== 'gate') ? b : db.ticket(b)?.parent;
    if (laterHead(db, outcome, o)) return o;
  }
  return null;
}
// id, when it is an open outcome other than this one, not above it and not under it; else null.
function laterHead(db, outcome, id) {
  const o = id ? db.ticket(id) : null;
  if (!o || id === outcome || ended(o) || !(o.job === 'review' || db.children(id).some(c => c.kind !== 'gate')) || ancestorsOf(db, outcome).includes(id) || ancestorsOf(db, id).includes(outcome)) return null;
  return id;
}
// Adds Done-when line `line` of `from` to `to` (when `to` has no line that reads the same) and returns { from: the line, line: its
// number on `to`, key }. The line leaves `from` after filing (applyReview). No line: null.
async function moveLine(db, adapters, from, to, line) {
  const l = db.lines(from).find(x => x.line === [line].flat()[0]);
  if (!l) return null;
  const n = (await addLines(db, adapters, to, [l.detail ? `${l.text}\n${l.detail}` : l.text])).findIndex(x => x.text === l.text);
  return { from: l, line: n + 1, key: db.lines(to).find(x => x.line === n + 1)?.key ?? null };
}

// The owner's picks filed under this outcome, on the line they serve, never as a root outcome beside it. The
// review's plans that are not for picks are filed as plans; the leaves of a plan for picks, the fallback's tickets for picks it left
// out, and the picks no plan accounts for are tickets here, in the order they were picked, with the blockers filePicksUnder gives.
// Each pick is marked filed by the tickets that cover it; one already filed (by `covers`) files nothing more.
async function filePicksHere({ db, adapters, rules, ticket, run, plans, pending, missing, owedSet, line, seen }) {
  const at = p => db.entries(p.ticket, 'pick').find(e => e.key === `picked:${p.ticket}:${p.round}`)?.at ?? 0;
  const picks = [...pending].sort((a, b) => at(a) - at(b));
  const order = new Map(picks.flatMap((p, i) => p.findings.map(f => [f.key, i])));
  for (const x of plans) x.picks = x.ok && [...accountedKeys(x.plan)].some(k => owedSet.has(k));
  const filed = [], refused = [];
  for (const { plan, line: l, answer, i, picks: forPicks } of plans) {
    if (forPicks) continue;
    const x = await fileTree(db, adapters, rules, { key: `outcome:${run}:${i}`, parent: ticket.id, source: ticket.id, plan, answer, line: l, candidates: seen });
    filed.push(x); refused.push(...x.refused);
  }
  // A review plan that names no `covers` stands for every pick, as a plan always has: nothing more is filed for them.
  const standsFor = plans.length > 0 && !plans.some(x => x.ok && usesCovers(x.plan)) ? filed[0]?.head ?? null : null;
  // A pick is filed once (ruled 2026-12-25): a leaf keeps the repository and the whole text of the picks it covers; a leaf whose picks
  // a ticket already covers, and a pick a ticket already covers, file nothing more, whichever of the plan and the fallback came first.
  const served = coveredKeys(db), every = pending.flatMap(p => p.findings);
  const planned = plans.filter(x => x.picks).flatMap(x => planLeaves(wholePlan(x.plan, every))).filter(c => !(c.covers?.length && c.covers.every(k => served.has(String(k)))));
  const covered = new Set(planned.flatMap(c => c.covers ?? []));
  const rest = (standsFor ? [] : planned.length ? pending.flatMap(p => p.findings.filter(f => missing.includes(f.key) && !covered.has(f.key))) : pending.flatMap(p => p.findings)).filter(f => !served.has(String(f.key)));
  const skipped = plans.filter(x => x.picks).flatMap(x => x.plan.skipped ?? []);
  const first = c => Math.min(...(c.covers?.length ? c.covers : [c.key]).map(k => order.get(k) ?? Infinity));
  const leaves = [...planned.map(c => ({ ...c, agent: true })), ...mergeFindings(rest)].sort((a, b) => first(a) - first(b));
  const ids = await filePicksUnder(db, adapters, rules, ticket.id, leaves, { key: `pick:${run}`, picks, line });
  const all = filedKeys(db, ticket.id);
  for (const p of picks) {
    if (pickFiled(db, p.ticket, p.round)) continue;
    const firstKey = pickNeedKey(p.ticket, p.round), key = db.entries(p.ticket, 'need').some(n => n.key === firstKey) ? `${firstKey}:again` : firstKey;
    const by = [...new Set(all.filter(f => p.findings.some(x => x.key === f.key)).map(f => f.id))];
    const body = standsFor ? { kind: 'new-outcome', title: db.ticket(standsFor)?.title ?? '', outcome: standsFor, plan: plans[0].plan }
      : { kind: 'tickets', title: db.ticket(ticket.id)?.title ?? '', outcome: ticket.id, plan: { under: ticket.id, line, tickets: by, ...(skipped.length ? { skipped } : {}) } };
    db.addEntry({ ticket: p.ticket, kind: 'need', key, body: { ...body, source: p.ticket, answer: p.answer ?? null } });
  }
  return { verdict: 'files', filed: [...filed.map(x => x.head), ...ids], made: [...filed.flatMap(x => x.all), ...ids], keepOpen: true, ...(refused.length ? { refused } : {}) };
}

// Picks no open outcome can take: each is marked filed with the reason (its need record holds the refusal as its plan, so no filing
// run starts again), and the reason is written on the holder and on the audit, and said on the holder in the tracker.
async function refusePicks(db, adapters, holder, pending, why) {
  for (const p of pending) {
    if (pickFiled(db, p.ticket, p.round)) continue;
    const first = pickNeedKey(p.ticket, p.round), key = db.entries(p.ticket, 'need').some(n => n.key === first) ? `${first}:again` : first;
    db.addEntry({ ticket: p.ticket, kind: 'need', key, body: { kind: 'refused', title: db.ticket(holder)?.title ?? holder, why, source: p.ticket, outcome: holder, answer: p.answer ?? null, plan: { refused: why } } });
    db.addEntry({ ticket: p.ticket, kind: 'note', key: `picks-refused:${p.ticket}:${p.round}`, body: { text: why } });
  }
  db.addEntry({ ticket: holder, kind: 'note', key: `picks-refused:${holder}:${pending.map(p => `${p.ticket}:${p.round}`).join(',')}`, body: { text: why } });
  try { await adapters.tracker?.comment?.(holder, why, `picks-refused:${holder}`); } catch { /* the notes on the holder and the audit still say it */ }
  return { verdict: 'files', filed: [], made: [], keepOpen: true, refused: [{ id: holder, why }] };
}

// The repository a line's own tickets used last: the one an engine-made ticket for that line takes (its agent may move it).
function lastRepoOf(db, outcome, line, repos) {
  const kids = db.children(outcome).filter(k => k.kind !== 'gate' && k.repo && (!repos?.length || repos.includes(k.repo)) && [k.line].flat().includes(line));
  return kids.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0) || (b.change ?? 0) - (a.change ?? 0))[0]?.repo ?? null;
}

// A line the engine already filed its own ticket for, and that ticket closed with the line still not met, gets no second one: that
// ticket had nothing it could do (OSS-2402 filed "Make this true: One question per finding" three times in 20 minutes while the line
// waited on findings that only another line can bring, 2026-12-12). The review must name the work or the wait itself.
export const engineTried = (db, outcome, line) => db.children(outcome).some(k => k.stage === 'done' && ENGINE_LINE_TICKET.test(k.title ?? '') && [k.line].flat().includes(line));
function untried(db, outcome, run, lines) {
  const tried = lines.filter(l => engineTried(db, outcome, l.line));
  if (tried.length) db.addEntry({ ticket: outcome, kind: 'note', key: `tried:${run}`, body: { text: `No new ticket for line${tried.length > 1 ? 's' : ''} ${tried.map(l => l.line).join(', ')}: the engine's own ticket for ${tried.length > 1 ? 'them' : 'it'} already closed and the line is still not met. The next review names the work or what it waits on.` } });
  return lines.filter(l => !tried.includes(l));
}

// The ticket the engine files for a Done-when line the review found not met, from the review's own value and evidence for it.
const lineTicket = (l, repo = null, said = '', done = []) => ({ title: `Make this true: ${l.text}`.slice(0, 200), line: l.line, auto: true, ...(repo ? { repo } : {}),
  body: [`The outcome review found this Done-when line not met.`, l.value != null ? `Measured: ${l.value}` : null, l.evidence ? `Evidence: ${l.evidence}` : null,
    said ? `The review said: ${said}` : null, done.length ? `Done tickets under this line: ${done.join(', ')}` : null, '', 'Done when', `- ${l.text}`].filter(x => x !== null).join('\n') });

// The answer of a review that files for proof lines with a gap: tickets (more), or met when nothing is to be filed for them. An answer
// that says more and names no ticket, or gives a ticket for such a line with a verdict that drops it, would leave the gap marked as
// looked at with nothing filed, so it goes back once. On the second miss its ticket is filed, or the engine files the line's ticket as
// for a line judged not met. A plain wait goes back once too: a second one says that nothing is to be filed.
function gapAnswer(db, run, outcome, r, outputs, { redo, judges, repos }) {
  const gaps = gapsOf(outputs), own = (r.tickets ?? []).filter(t => [t?.line].flat().some(n => gaps.some(g => g.line === n)));
  const bare = r.verdict === 'more' && !r.tickets?.length, dropped = ['met', 'wait'].includes(r.verdict) && own.length > 0, idle = r.verdict === 'wait' && !own.length && !judges;
  if (!bare && !dropped && !idle) return r;
  const s = gaps.length > 1 ? 's' : '', which = `line${s} ${gaps.map(g => g.line).join(', ')}`;
  if (redo && !db.entries(outcome, 'instruction').some(x => x.key.startsWith(`redo:${run}:`)))
    throw reask(`the review said ${r.verdict} ${dropped ? 'with a ticket it would drop' : 'with no ticket'} for ${which}`, `Your verdict is "${r.verdict}"${dropped ? `, and your plan has a ticket for ${which}: only "more" files tickets` : ' and you named no ticket'}. This review files for ${which} (${gaps.map(g => `line ${g.line}: ${g.reason}`).join('; ')}) and never judges ${s ? 'them' : 'it'}. When work is missing, say more with the fewest tickets that cover it, each with its "line". When nothing is to be filed, say met with no ticket: the proof check still decides the line${s}. Send the whole RESULT line again.`);
  if (dropped) return { ...r, verdict: 'more', tickets: own };
  if (idle) return r;
  const lines = db.lines(outcome), kids = db.children(outcome);
  const todo = untried(db, outcome, run, gaps.map(g => ({ ...lines.find(l => l.line === g.line), value: null, evidence: g.reason })));
  return { ...r, tickets: todo.map(l => { const mine = kids.filter(k => k.stage === 'done' && k.kind !== 'gate' && [k.line].flat().includes(l.line)), open = mine.flatMap(k => { const m = missingOf(db, k.id); return [...m.missing.map(x => x.part), ...m.findings.map(f => f.title)]; });
    return lineTicket(l, lastRepoOf(db, outcome, l.line, repos), [String(r.result ?? '').slice(0, 600), open.length && `Left open: ${open.join('; ').slice(0, 2000)}`].filter(Boolean).join(' '), mine.map(k => k.id)); }) };
}

// A wait files no work and ends the run; the router holds the outcome until its next look (src/watch.mjs). A wait round writes no
// `made` entry, so it never counts toward the review-round cap. Lines still at wait at their date ask the owner, once for the outcome.
async function watchLook(db, run, ticket, judged, now, adapters, rules) {
  const open = judged.filter(l => l.state === 'open').map(l => l.line);
  if (open.length) throw reask(`the review waits but did not judge line${open.length > 1 ? 's' : ''} ${open.join(', ')}`, `Your answer waits, but it gives no result for line${open.length > 1 ? 's' : ''} ${open.join(', ')}. Give a result for every Done-when line. Send the whole RESULT line again.`);
  const waiting = judged.filter(l => l.state === 'wait'), late = waiting.filter(l => l.due <= now);
  if (late.length) {
    const n = late.map(l => l.line), s = late.length > 1 ? 's' : '';
    await raise(db, ticket.id, { need: { kind: 'ticket' }, ...titleBody(`Done-when line${s} ${n.join(', ')} ${late.length > 1 ? 'have' : 'has'} reached ${late.length > 1 ? 'their' : 'its'} date and ${late.length > 1 ? 'are' : 'is'} still not there. Watch 30 more days, or stop watching?`, 'Watch the late Done-when lines 30 more days, or stop watching?'),
      choices: [{ label: WATCH_MORE, description: `The date of line${s} ${n.join(', ')} moves 30 days out. The engine looks again by itself and files no work.` },
        { label: WATCH_STOP, description: `Line${s} ${n.join(', ')} read not met. The next review files work for ${late.length > 1 ? 'them' : 'it'}, or asks you.` }],
      suggestion: WATCH_MORE, evidence: late.map(l => `line ${l.line} "${l.text}": now ${l.value ?? 'no value'}, measured by ${l.method ?? 'no method'}`), watch: n, class: 'owner' }, adapters, rules);
    return { verdict: 'ask', watch: n, keepOpen: true };
  }
  if (!waiting.length) return { verdict: 'lines', keepOpen: true }; // a line review whose judged lines do not wait
  // An Event line has no timed look (next null): it wakes on its event.
  const next = Math.min(...waiting.map(l => l.next ?? Infinity));
  const when = Number.isFinite(next) ? `at ${new Date(next).toISOString()}` : `when ${waiting.length > 1 ? 'their events come' : 'its event comes'}`;
  db.addEntry({ ticket: ticket.id, kind: 'note', key: lookKey(ticket.id, run), body: { text: `Watching line${waiting.length > 1 ? 's' : ''} ${waiting.map(l => l.line).join(', ')}: next look ${when}.` } });
  return { verdict: 'wait', next: Number.isFinite(next) ? next : null, keepOpen: true };
}

// Once a pull request's checks finish, the run record adds the CI minutes and spend of its head, once per head.
// A failed read never fails the wait.
async function noteCi(db, run, ticket, hub, n) {
  if (!db || !run || !hub.ciUsage) return;
  try {
    const { head, minutes, cost } = await hub.ciUsage(n);
    if (db.addEntry({ ticket: ticket.id, kind: 'ci', key: `ci:${run}:${head}`, body: { run, pr: n, head, minutes, cost } }))
      db.noteRun(run, { ciMinutes: minutes, ciCost: cost });
  } catch {}
}

const wakesOn = (wake, check) => Object.assign(check, { wake });

// With no branch named, the ticket's own branch: the agent adapter's prefix, as its worktrees and the stray sweep use.
function branchOf(ticket, outputs, step, prefix) {
  if (step.branch) return step.branch;
  if (typeof outputs.branch === 'string') return outputs.branch;
  for (const v of Object.values(outputs)) if (v && typeof v.branch === 'string') return v.branch;
  return branchFor(ticket.id, prefix);
}

// `page` (page work only): whether the served page holds the merge; while it does not, the report says "Not live", not "Done".
function report(outputs, page = null) {
  const vals = Object.values(outputs);
  const result = vals.find(v => v && typeof v.result === 'string')?.result;
  const pr = vals.find(v => typeof v === 'string' && /\/pull\/\d+/.test(v));
  return [`${page && !page.live ? 'Not live' : 'Done'}: ${result ?? 'the runbook finished'}`, pr === undefined ? (vals.includes(NO_CHANGE) ? (vals.some(v => v?.noChange === true) ? 'No pull request: the build changed nothing.' : 'No pull request: main already held the work.') : null) : `Pull request: ${pr}`,
    page && (page.live ? `Live: ${page.why}` : page.why)].filter(Boolean).join('\n');
}
