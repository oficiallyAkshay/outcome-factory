// The landing of a ticket's work. The agent that wrote the change also pushes it, opens its pull request, waits for its checks, fixes red
// checks, settles a conflict and merges, and keeps its slot until the merge. The engine starts an agent again, on the same branch with the
// state of the pull request, only when the agent's process is lost or it ends its turn before the merge (`landWait`, `landingState`,
// `landingFault`). This file holds the texts the agent gets and that read. A run that began under an older runbook meets the same rules: its steps `github.push` and `github.pr.open`
// do nothing, and its merge wait sends the work back to the agent with the landing text (src/steps.mjs).
import { backoff } from './until.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { hubFor } from './pr-home.mjs';
import { noPick, smallFix } from './roles.mjs';
import { REVERT } from './watch.mjs';
import { pageTicket } from './design-gate.mjs';
import { rootOf } from './filing.mjs';
import { OUTCOME } from '../scripts/pr-kind.mjs';
import { MERGE_TEXT } from './error-kind.mjs';
import { CHECK, LAND_MARK, LAND_END, LAND_LIMIT_MS, landsLater, onlyLands, landNow, mayLand } from './landing-step.mjs';

export { LAND_MARK, LAND_END, landsLater, onlyLands, landNow, mayLand };

// What an agent ends with ("waitsFor") while its checks run, at once. The run goes on to the check, which starts it again.
export const MERGE_WAIT = 'merge';
// Checks that still run send the agent back at once, then at most this often, so an agent that ends its turn at once cannot loop.
export const STILL_RUNS_MS = 15 * 60_000;
// The wait of the engine for the checks of a landing: with no message from GitHub for QUIET_MS it reads the pull request once. Checks that
// have not started yet get START_MS (a repository with no check at all is then taken as green). After LONG_MS of one wait the agent looks at
// what holds the checks.
// A check of the newest run that only ended cancelled runs again this long after the cancel, when no newer run came.
export const CANCEL_WAIT_MS = 20 * 60_000;
export const QUIET_MS = 15 * 60_000, START_MS = 2 * 60_000, LONG_MS = 90 * 60_000;
// The most rounds of one run that are not counted against `maxRedo`, and of one commit whose checks still run.
const ROUNDS = 12, STILL_ROUNDS = 4;
// The rounds of a landing whose fix ticket closed while its pull request stayed red are counted apart from the first fix rounds
// (`after` on the instruction). The wait between them doubles from AFTER_WAIT_MS, so a check nobody can fix starts no run every few minutes.
export const AFTER_ROUNDS = 3, AFTER_WAIT_MS = 30 * 60_000, AFTER_MAX_MS = 24 * 3600_000;
export const afterRounds = (db, ticket, run) => db.entries(ticket, 'instruction').filter(x => x.key.startsWith(`redo:${run}:`) && x.body?.after);
// The time the next round after the fix may start, or null when it may start now.
export function afterNext(db, ticket, run) {
  const made = afterRounds(db, ticket, run);
  return made.length ? made.at(-1).at + backoff(made.length, AFTER_WAIT_MS, AFTER_MAX_MS) : null;
}

// ---- The runbook ------------------------------------------------------------------------------------------------------------
export const landingWait = runbook => runbook?.steps?.find(s => s.until === CHECK) ?? null;
// The agent step the check sends unfinished work back to: the one it names, else the last agent step before it.
export const landerOf = (runbook, wait = landingWait(runbook)) => {
  const id = wait && (wait.onConflict ?? runbook.steps.slice(0, runbook.steps.indexOf(wait)).findLast(s => s.kind === 'agent')?.id);
  return (id && runbook.steps.find(s => s.id === id)) ?? null;
};

// ---- Who must look first ----------------------------------------------------------------------------------------------------
// Work for the owner's look merges only after his yes. A revert of a fix a watch still sees needs none.
export function needsLook(db, ticket) {
  if (ticket.roles?.includes(REVERT) || smallFix(ticket)) return false; // a small fix restores a look he approved already
  return noPick(ticket, ticket.parent ? db.ticket(ticket.parent) : null) || !!ticket.roles?.includes('owner-review');
}

// ---- The texts --------------------------------------------------------------------------------------------------------------
export const HOLD_MARK = 'Commit the work and end: do not land it yet';

const PAGE_FIRST = 'First look at your own change: when it touches a page, a style or a drawn file, commit and end without a push. A fresh agent reviews the page, and you are started again to land it.';

const PROTECTED = paths => `Protected paths: ${paths.join(', ')}. Only the owner can let a change to one of them out. When a push is refused for one, or your change touches one and you run on another machine, do this and nothing else: commit (on another machine also push the branch, as you are told there), open no pull request, do not take the lines out, and end with your RESULT line. The engine asks him and starts you again with his answer. When you have his yes for these lines, land them as below.`;

// Step 3 of the text. The agent keeps its pull request and its slot until the merge: it waits for the checks with a command that returns
// when a check changes, acts on the first failed job, and merges itself. A new agent starts only when its process is lost.
// Sent back to an agent that ends its turn for its checks: the pull request is its own until the merge.
export const KEEP_ON_PR = 'You ended your turn while your pull request is not merged. Stay on it: wait for its checks with `gh pr checks <number> --watch --fail-fast`, fix a failed job, take main in on a conflict and merge it yourself with `gh pr merge`. End your turn only when it is merged or you are blocked on something you cannot do.';
const WAIT = `3. Wait for its checks yourself, and keep going until the pull request is merged. Use a command that returns when a check changes, such as \`gh pr checks <number> --watch --fail-fast\`, so the wait costs few tokens and is not cut as silent; run it again after each return. The time GitHub holds a job in its queue is not counted against the time limit of this step. Act on the first failed job, not when the whole run ends. You end your turn only when the pull request is merged, or when you are blocked on something you cannot do. Leave nothing you need uncommitted.`;
export const LAND = ({ branch, outcome = null, page = false, guarded = [] } = {}) => `${LAND_MARK}. The work is finished only when its pull request is merged. Nobody else does any part of this, and you wait for no turn: go through these steps now, whatever other pull requests do. Where other text says that the engine pushes, opens the pull request or merges, this text wins.${page ? `\n${PAGE_FIRST}` : ''}${guarded.length ? `\n${PROTECTED(guarded)}` : ''}
1. Bring in the newest main before each push, so a conflict shows here and not at the merge: \`git fetch origin\`, then \`git merge origin/main\` (never a rebase). Then push: \`git push origin HEAD:${branch}\`. A push that is refused says why: fix that, commit and push again. Never skip a hook (no --no-verify) and never force a push.
2. Open the pull request with \`gh pr create\`, or update the open one of this branch with \`gh pr edit\`. Its body says in plain words what changed, and holds the line \`Kind: fix\` or \`Kind: feature\` (the same as "prKind" of your RESULT). A feature also has these lines, each on one line: \`Title:\`, \`Note:\` and \`Picture:\`, or only \`No note: <why>\` when a developer alone feels it.${outcome ? ` A feature with a note also has the line \`Outcome: ${outcome}\`.` : ''} When you made screenshots or a list of differences from a mock, the body shows them too. Name no ticket and nothing private: write the body in a file outside the repository, run \`git hook run commit-msg -- <file>\` (the screen of your commit messages), take out what it refuses, and give that file with --body-file. When the ticket names an open pull request to go on with, merge its branch into yours, open your own and close that one with a comment that names yours.
${WAIT}
4. A red check: read its failing log (\`gh run view <run> --log-failed\`), fix the cause, run only the test files of the files you changed, commit, push and go on from step 3. A job that was cut at its time limit, cancelled, or failed for a cause outside your change runs again once with \`gh run rerun <run> --failed\`; when it is cut again, find why it is slow. A check that fails on main too is not yours: say so in a comment on the pull request, wait for main, and do not fix main in this pull request. Close and reopen the pull request when a required check never starts.
5. A conflict: ${MERGE_TEXT}, resolve it so both sides keep their intent, commit, push and go on from step 3.
6. Every check of your newest commit has ended and none failed: merge it yourself with \`gh pr merge <number> --squash --match-head-commit <that commit>\` (another method only when the repository refuses a squash). Do not turn on auto-merge. Then \`gh pr view <number> --json state\` must say MERGED. When it does not, read why and go on from the step that fits.
7. When main already holds the work, merge origin/main into the branch and take the side of main where they differ, push, and close the pull request with a comment that says main holds the work.
Read GitHub only with the plain \`gh\` command, with no token of your own: it uses the shared read keys where the machine has them. When GitHub says its rate limit is spent, wait for the reset time it names and try again. When a check fails in seconds with a notice about the Actions budget, it ran no step: end blocked and name the notice.
End with "done" only when the pull request says MERGED, when it is closed because main holds the work, or when there was nothing to change. ${LAND_END}`;

export const HOLD = why => `${HOLD_MARK}: ${why}. Commit on this branch and end with your RESULT line. Do not open a pull request and do not merge. Do not push, unless you run on another machine and are told to push your commits there. The engine starts an agent again to land the work.`;
const LOOK_WHY = 'the owner must say yes to the look first', PAGE_WHY = 'a fresh agent reviews the page change first';
const MATCH_WHY = 'a fresh agent checks the built page first';


// The text a step's agent gets, or null for a step that lands nothing. rules.filing.alarms.under: the standing fix outcome, which never closes.
export function landingText(db, { runbook, step, ticket, run, rules = {}, branch }) {
  const wait = landingWait(runbook), lander = landerOf(runbook, wait);
  if (!lander || step.kind !== 'agent' || ![lander.id, lander.session].includes(step.id)) return null;
  const steps = runbook.steps, later = steps.slice(steps.findIndex(s => s.id === step.id) + 1);
  const gated = steps.some(s => s.run === 'github.look' || s.run === 'github.pr.arm'), looks = needsLook(db, ticket);
  const root = rootOf(db, ticket.id), outcome = root !== ticket.id && root !== (rules.filing?.alarms?.under ?? null) && OUTCOME.test(root) ? root : null;
  const land = page => LAND({ branch, outcome, page, guarded: rules.screen?.protected });
  if ((onlyLands(step) || mayLand(db, run)) && (gated || !looks)) return land(false);
  if (looks) return HOLD(LOOK_WHY);
  if (later.some(s => s.run === 'design.matched')) return HOLD(MATCH_WHY);
  const review = later.some(s => s.when === 'design.pageChanged');
  return review && pageTicket(ticket) ? HOLD(PAGE_WHY) : land(review);
}

// ---- The engine's wait for the checks ------------------------------------------------------------------------------------------
// While an agent whose session can go on has ended its turn for its checks, the run holds { began, since, next, head, pr }:
//   began  when the wait began                    since  when the engine last looked: a message stored from then on is news
//   next   when it reads with no message (null: it reads at the next look, so a check that ended before the wait began is seen)
const WAITS = 'landwait:';
export const landWait = (db, run) => { try { return JSON.parse(db.meta(`${WAITS}${run}`) ?? 'null'); } catch { return null; } };
export const holdLanding = (db, run, more = {}) => { const w = { began: db.now(), since: db.now(), next: null, ...landWait(db, run), ...more }; db.meta(`${WAITS}${run}`, JSON.stringify(w)); return w; };
export const endLandWait = (db, run) => { if (db.meta(`${WAITS}${run}`) !== null) db.meta(`${WAITS}${run}`, null); };

// The messages of GitHub that may end the wait: the end of the pull request, or a finished check of the commit it waits for. A check of an
// older commit (a run that a newer push cancelled) says nothing.
export const LAND_NEWS = ['pr.merged', 'pr.closed', 'check.finished'];
export const landNews = (db, ticket, w) => db.eventSeen(ticket, w.since, ['pr.merged', 'pr.closed'])
  || db.eventsOf([ticket], w.since - 1).some(e => e.type === 'check.finished' && (!w.head || !e.payload?.sha || e.payload.sha === w.head));

// Is a round of the landing left out of the count of `maxRedo`? After a wait of the engine, the first round for a commit and what its pull
// request shows is: the agent did what it was asked and now hears the result. The same result for the same commit is counted, so an agent
// that ends its turn at once cannot loop, and ROUNDS bounds them all. Checks that only still run are left out a few times for one commit.
export function freeRound(db, { run, ticket, state, waited }) {
  const made = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:`));
  const rounds = made.slice(made.findLastIndex(x => x.key.includes(':retry:')) + 1).filter(x => x.body?.landing);
  const same = rounds.filter(x => x.body.landing === state.on && (x.body.head ?? null) === (state.p?.head ?? null)).length;
  return rounds.length < ROUNDS && (state.on === 'checks' ? same < STILL_ROUNDS : !!waited && same === 0);
}

// Can the agent of this run be sent back for the landing once more? The count is the one of `redo` (src/runner.mjs): rounds of the landing that
// are not free, since the owner's last "Try again". With none left, a clean pull request is not failed for it: the engine merges it itself.
export function roundsSpent(db, { run, ticket, sid, max = 2 }) {
  const made = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`));
  const since = made.slice(made.findLastIndex(x => x.key.includes(':retry:')) + 1).filter(x => x.body?.landing && !x.body.free && !x.body.after);
  return since.length >= max;
}

// Does the pull request fail only as the red main does, after its agent had a round for that? Then no agent can end it: the run waits for
// main (src/main-red.mjs). main: the failed tests of the red main, null when it passes.
export function failsAsMain(db, { run, ticket, state, main, tests = [] }) {
  if (!main || !db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`) && x.body?.landing === state.on)) return false;
  return state.on === 'red' ? tests.length > 0 && tests.every(t => main.includes(t.name)) : state.on === 'green' && !!state.p.checks?.onMain?.length;
}

// Was the agent of this run already sent back for failed checks at this commit?
const heardRed = (db, run, ticket, head) => db.entries(ticket.id, 'instruction').some(x => x.key.startsWith(`redo:${run}:`) && x.body?.landing === 'red' && (x.body.head ?? null) === (head ?? null));

// ---- The state of the landing -----------------------------------------------------------------------------------------------
export const branchOf = (ticket, outputs = {}, step = {}, prefix) => step.branch ?? (typeof outputs.branch === 'string' ? outputs.branch : null)
  ?? Object.values(outputs).find(v => v && typeof v.branch === 'string')?.branch ?? branchFor(ticket.id, prefix);

// The pull requests of a ticket the engine recorded as merged, by number (src/steps.mjs noteMerge writes each once).
export const mergesOf = (db, id) => db.runsOf(id).flatMap(r => db.eventsKeyed(`engine:merged:${r.id}:`)).map(e => Number(e.key.split(':').at(-1)));

// A merged pull request stays merged, and its head and branch stay: once a run has seen one, no later read of the run asks for it again.
export const SEEN_MERGED = 'seenmerged:';

// git's words for two histories with no commit in common.
const NO_BASE = /no merge base/i;
// Does the record of the run say its pull request merged: the engine noted the merge, a look saw it merged, or GitHub told of its merge?
export const mergeRecorded = (db, run, ticket) => db.eventsKeyed(`engine:merged:${run}:`).length > 0 || db.meta(`${SEEN_MERGED}${run}`) !== null
  || db.eventsOf([ticket], 0).some(e => e.type === 'pr.merged' && db.pr(run) !== null && e.payload?.number === db.pr(run));

// Where the work of a run is: { on, pr?, p?, branch }.
//   merged   its pull request is merged and the branch holds nothing newer
//   nothing  no pull request is open and the branch adds nothing to main
//   checks   the pull request is open and its checks run      red       a check failed
//   conflict it conflicts with main                           green     open with nothing in its way, and not merged
//   closed   closed with no merge, and main lacks the work    none      no pull request holds the work
// known: the pull request the engine already waits on: while it is open, its branch is not asked for one.
// claims: the run's own steps say that it changed nothing, so with no pull request there is nothing to compare.
export async function landingState({ db, run, ticket, outputs, step, adapters, claims = false, known = null }) {
  const branch = branchOf(ticket, outputs, step, adapters.agent?.branchPrefix), had = db.pr(run);
  if (adapters.githubFor && !ticket.repo && had === null) return { on: 'nothing', branch };
  const hub = hubFor(adapters, ticket), at = { branch, base: step?.base, cwd: step?.cwd, ticket: ticket.id };
  // A branch that shares no history with main (the repository was replaced by a new one of the same name) cannot be compared. When the run's
  // record says its pull request merged, main holds the work: nothing differs. Otherwise no try can clear it: the step ends with its cause.
  const differs = async () => {
    try { return (await hub?.changed?.(at)) !== false; } catch (e) {
      if (!NO_BASE.test([e?.message, e?.stderr, e?.err].join('\n'))) throw e;
      if (mergeRecorded(db, run, ticket.id)) return false;
      throw Object.assign(new Error(`the branch ${branch} shares no history with main of ${hub?.slug ?? 'the repository'}: the repository was replaced by a new one of the same name, and no pull request of this run is recorded as merged, so the landing cannot be read`), { kind: 'fatal', final: true, faultCause: 'replaced-repo' });
    }
  };
  const read = async n => {
    const from = n === had ? hubFor(adapters, ticket, run) : hub, slug = from.slug ?? null;
    const seen = JSON.parse(db.meta(`${SEEN_MERGED}${run}`) ?? 'null');
    if (seen && seen.pr === n && seen.slug === slug) return seen.p;
    const p = await from.pr(n);
    if (p?.state === 'merged') db.meta(`${SEEN_MERGED}${run}`, JSON.stringify({ pr: n, slug, p: { state: p.state, head: p.head, branch: p.branch } }));
    return p;
  };
  let p = known === null ? null : await read(known), pr = known;
  if (p?.state !== 'open') {
    pr = (await hub?.findPr?.(branch))?.number ?? had;
    p = pr === null ? null : pr === known && p ? p : await read(pr);
  }
  if (pr !== null && !p) throw Object.assign(new Error(`pull request ${pr} could not be read`), { kind: 'transient' });
  const tip = p?.state === 'open' ? null : await hub?.localHead?.(at) ?? null;
  let held = false;
  if (pr === null || (p.state !== 'open' && tip && p.head && tip !== p.head)) {
    // The agent opened one since the last look, and it is merged or closed already. A merged pull request of an earlier run on the same
    // branch is not this work.
    const spent = new Set(mergesOf(db, ticket.id));
    const facts = await hub?.branchFacts?.(branch) ?? { tip: null, prs: [] }, head = tip ?? facts.tip, merged = x => String(x.state).toLowerCase() === 'merged';
    const mine = facts.prs.filter(x => x.number !== pr && !spent.has(x.number)), next = mine.find(x => merged(x) && x.head === head) ?? (pr === null ? mine.find(merged) ?? mine[0] : null);
    if (next) { pr = next.number; p = await read(pr) ?? p; }
    // The branch tip is the head of a merged pull request the engine already counted: main holds this work, though a later change to the same
    // files can make a merge of the branch look like a change (a squash merge, then main moved on).
    else if (head) held = facts.prs.some(x => merged(x) && x.head === head);
  }
  if (pr === null) return !held && !claims && (await differs()) ? { on: 'none', branch } : { on: 'nothing', branch };
  const found = { pr, p, branch };
  if (p.state === 'merged') {
    // Commits made after the merge are work main lacks: they need a pull request of their own.
    if (held || !tip || !p.head || tip === p.head || await Promise.resolve(hub.holds?.(tip, p.head)).catch(() => false) || !(await differs())) return { on: 'merged', ...found };
    // Later commits that the ticket asked to throw away: the branch opened a newer pull request, it was closed unmerged, and the run says it
    // changed nothing (a planted leak pushed on the branch of an earlier merged change). Main lacks them on purpose.
    if (claims && ((await hub?.branchFacts?.(branch))?.prs ?? []).some(x => x.number > pr && String(x.state).toLowerCase() === 'closed')) return { on: 'merged', ...found };
    return { on: 'none', branch, after: pr };
  }
  // A pull request the ticket itself asks to close unmerged (a planted leak that the gate must refuse) is no work to land: the run says so with noChange.
  if (p.state !== 'open') return !claims && (await differs()) ? { on: 'closed', ...found } : { on: 'nothing', ...found };
  if (p.conflicting) return { on: 'conflict', ...found };
  // A failed check is acted on at once, also while others run: a slow one must not hide it. Two waits stay: only cancelled jobs (their run
  // cannot start again before it ends), and a commit whose agent already heard of the failure (the rest of its checks may tell it more).
  const failed = p.checks?.failing?.length > 0;
  if (p.checks?.pending?.length && (!failed || p.checks.cancelledAt || heardRed(db, run, ticket, p.head))) return { on: 'checks', ...found };
  // A check of the newest head that GitHub does not list yet (none at all, or a required one that has not started) is no ended check: with no
  // wait begun yet the pull request reads as checking, so no agent is told to merge while one may still appear. The wait then holds the
  // START_MS / QUIET_MS window itself (src/steps.mjs).
  const c = p.checks ?? {};
  // With a wait begun, the head's checks get their window (START_MS / QUIET_MS) from the first look at THIS head: a newer head, or a window
  // not yet spent, is still checking, so green means every check of the newest head ended or was never going to start.
  const w = landWait(db, run), window = c.none ? START_MS : QUIET_MS;
  if (!failed && (c.none || c.missing?.length) && (!w || (w.head && p.head && w.head !== p.head) || db.now() - w.began < window)) return { on: 'checks', ...found };
  return { on: failed ? 'red' : 'green', ...found };
}

// The pull requests of the ticket's other runs that are still open: [{ pr, slug }]. A ticket never ends done while one is.
export async function openBefore({ db, run, ticket, adapters, pr = null }) {
  const seen = new Set(), out = [];
  for (const r of db.runsOf(ticket.id)) {
    const n = db.pr(r.id), from = db.meta(`movedfrom:${r.id}`);
    if (n === null || r.id === run) continue;
    const hub = hubFor(adapters, from ? { ...ticket, repo: from } : ticket, r.id), key = `${hub?.slug}#${n}`;
    if ((n === pr && !from) || seen.has(key)) continue;
    seen.add(key);
    const state = hub?.prState ? await hub.prState(n) : (await hub?.pr?.(n))?.state;
    if (state === 'open') out.push({ pr: n, slug: hub.slug ?? null });
  }
  return out;
}

// ---- The send-back ----------------------------------------------------------------------------------------------------------
// The public scan reads the patch of every commit of the branch: a refusal in an earlier commit stays after a fix commit on top, so a fix round that only adds commits never clears it: this is the one case for a force push, and the run stays on this machine for it.
export const SCAN_REFUSED = /spillproof ci: refused:/;
// A format check prints the lines it would change (rustfmt: "Diff in <file>:<line>:", gofmt: "diff -u", prettier: "[warn] <file>"); the tool, not a hand edit, makes them right.
export const FORMAT_FAILED = /^Diff in \S+:\d+:|^diff -u |^\[warn\] \S+\.\w+$|Code style issues found/m;
export const FORMAT_TEXT = 'A format check failed: run the formatter of that language over the whole project (cargo fmt, gofmt, prettier) and commit what it changes, so every file the check names is rewritten by the tool, never by hand.';
// A gate that skips its tests on a pull request edit looks for a passed run of this head and finds none: only a new commit starts the tests, so a body edit or a rerun of the gate never clears it.
export const UNTESTED_HEAD = /no passed run tested this head/;
export const UNTESTED_TEXT = 'The gate found no passed test run for this head: its tests were skipped on an edit of the pull request, and no earlier run tested this head. Do not edit the pull request body or rerun the gate: neither starts the tests. Push a new commit (merge origin/main, or add the next piece of work) so the tests run on the new head, then go on from step 3.';
export const SCAN_SQUASH = 'The public scan refused a line that an earlier commit of this branch added. The scan reads every commit of the branch, so a new commit on top never clears it. Write the refused text another way in the files, then make the branch one commit of the same tree: merge origin/main, git reset --soft to the base, git commit, and push it with git push --force-with-lease: the branch on the remote still holds the refused commit, so a plain push is refused, and merging that old head back into the branch brings the refused commit back into the scan, so never do that. Check with git log -p main..HEAD, not only git diff main.';

// The words of the send-back for a clean pull request that is behind main: the run reads its own earlier send-backs by them.
export const BEHIND_TOLD = /is open and no check of it failed, but its branch is behind main/;
const shown = (s, failure) => {
  const n = s.pr, checks = s.p?.checks ?? {};
  switch (s.on) {
    case 'red': return { said: `checks failed on pull request ${n}: ${checks.failing.join(', ')}${checks.ran?.length ? ` (run ${checks.ran.join(', ')})` : ''}`,
      told: [`The checks of pull request ${n} failed: ${checks.failing.join(', ')}.`, checks.pending?.length && `Others still run (${checks.pending.join(', ')}): do not wait for them.`,
        failure.tests?.length && `These tests failed in CI: ${failure.tests.map(t => `"${t.name}"${t.file ? ` (${t.file})` : ''}`).join('; ')}.`,
        checks.cut?.length && `These jobs were cancelled at their time limit, not failed by a test: ${checks.cut.map(j => `${j.name}${j.minutes ? ` (after ${j.minutes} minutes)` : ''}`).join(', ')}. Find why they ran so long and make them end inside the limit, or run them again once with gh run rerun <run> --failed.`,
        'CI tests this branch together with the newest main, so merge origin/main first and fix the cause in the merged tree.',
        SCAN_REFUSED.test(failure.log ?? '') && `${SCAN_SQUASH} This is the one case where a force push is right.`, FORMAT_FAILED.test(failure.log ?? '') && FORMAT_TEXT, UNTESTED_HEAD.test(failure.log ?? '') && UNTESTED_TEXT, failure.log && `The failing log, the last lines of each failed job:\n${failure.log}`] };
    case 'conflict': return { said: `merge conflict on pull request ${n}`, told: [`Pull request ${n} conflicts with main: other pull requests merged while this one ran. Read the ticket or pull request that changed the other side before you resolve it.`] };
    case 'checks': return { said: `the checks of pull request ${n} still run`, told: [`Pull request ${n} is open and its checks still run: ${[...(checks.pending ?? []), ...(checks.missing ?? [])].join(', ') || 'none is listed yet'}. Go on from step 3.`] };
    case 'green': return { said: `pull request ${n} is open and not merged`, told: [s.mergeError && `The engine tried to merge pull request ${n} itself and GitHub refused: ${s.mergeError} Read that cause, clear it and merge; merging again with no change does nothing.`, s.p?.refused === 'draft'
      ? `Pull request ${n} is still a draft, so GitHub refuses the merge. Run gh pr ready ${n}, then go on from step 6. Merging again while it is a draft changes nothing.`
      : s.p?.refused === 'blocked'
      ? `Pull request ${n} is open and no check of it failed, but a rule of the repository blocks the merge. Read why (gh pr view ${n} --json reviewDecision,mergeStateStatus and the pull request page), clear that cause, push if you changed the branch, and go on from step 3. Merging again with no change does nothing.`
      : s.p?.behind
      ? `Pull request ${n} is open and no check of it failed, but its branch is behind main, so GitHub refuses the merge: ${MERGE_TEXT}, push, and go on from step 3. Merging again with no new commit changes nothing.`
      : checks.missing?.length
      ? `Pull request ${n} is open and no check of it failed, but these required checks never started: ${checks.missing.join(', ')}. Merging again changes nothing. Close the pull request and open it again (gh pr close ${n}, then gh pr reopen ${n}) so GitHub starts them, then end your turn as step 3 says.`
      : `Pull request ${n} is open, no check of it failed, and it is not merged. Go on from step 6. When GitHub refuses the merge, no check failed and GitHub reports no conflict, end your turn as step 3 says and do not merge origin/main: the ruleset does not need the branch up to date, and a merge of main starts every check again. Merge origin/main only for a conflict that GitHub reports (step 5) or for a failed check (step 4).`,
      checks.onMain?.length && `These checks failed here and fail on main too: ${checks.onMain.join(', ')}. When GitHub refuses the merge for them, end your turn: you are started again once main passes.`] };
    case 'closed': return { said: `pull request ${n} closed without merging`, told: [`Pull request ${n} was closed without merging, and main does not hold the work. When the ticket asked you to close it unmerged, end with "noChange": true in your RESULT line and nothing more is due. Otherwise do not reopen it and do not wait for it: push the branch ${s.branch} if it holds commits the remote lacks, open a new pull request for it with gh pr create (never reopen the closed one), and go on from step 3.`] };
    case 'earlier': return { said: `pull request ${s.before.map(b => b.pr).join(', ')} of an earlier run of this ticket is still open`,
      told: [`An earlier run of this ticket left open: ${s.before.map(b => (b.slug ? `${b.slug}#${b.pr}` : `pull request ${b.pr}`)).join(', ')}. Take each to its merge when its work is still wanted, else close it with a comment that gives the reason. The ticket is not done while one is open.`] };
    default: return { said: `no pull request holds the work of the branch ${s.branch}`, told: [s.after ? `Pull request ${s.after} is merged, and the branch ${s.branch} holds later work that main lacks. It needs a new pull request.` : `The branch ${s.branch} holds work that main lacks, and no pull request is open for it.`] };
  }
};

// The error of a landing that is not finished: the runner sends the work back to its agent with `sendBack` (src/runner.mjs). `free`:
// the round is not counted (freeRound). The text stands by itself: a session on another machine has read nothing.
export function landingFault(state, { text, failure = {}, free = state.on === 'checks', after = false }) {
  const { said, told } = shown(state, failure), red = state.on === 'red';
  return Object.assign(new Error(said), { landing: state.on, free: free && !after, ...(after && { after }), kind: red ? 'checks-failed' : state.on === 'conflict' ? 'conflict' : 'fatal', pr: state.pr ?? null, head: state.p?.head,
    ...(!red && state.on !== 'conflict' && state.on !== 'checks' && { faultCause: 'landing-unfinished' }), ...(state.on === 'checks' && { faultCause: 'landing-checks-running' }), ...(state.on === 'conflict' && { faultCause: 'landing-conflict' }),
    ...(red && SCAN_REFUSED.test(failure.log ?? '') && { rewrites: true }),
    ...(red && { checksFailed: true, failing: state.p.checks.failing, failedTests: failure.tests ?? [], failedLog: failure.log ?? '' }), ...(state.on === 'conflict' && { conflict: true }),
    sendBack: [`The work of this ticket is not finished: it is not on main yet. Branch: ${state.branch}.`, ...told, 'This is your work, never a question to the owner. Finish the landing now.', `\n${text}`].filter(Boolean).join(' ') });
}
