// The controller loop: read events, reclaim expired claims, plan slots, start jobs, resume waiting jobs.
// A tick never waits on a job. Each job runs in its own process when `process` is set (in this process otherwise),
// renews its claim with a heartbeat, and writes its own end state. A run whose job died resumes at its first
// unfinished step: on the next tick when this controller saw the death, or when the claim runs out.
import { unstick, unfiledPass } from './unstick.mjs';
import { reopenAgain, faultReturns } from './fault-watch.mjs';
import { markHandPark } from './hand-park.mjs';
import { reapJob } from './proc-start.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statfsSync, existsSync, statSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { budgetPass } from './actions-budget.mjs';
import { createHash } from 'node:crypto';
import { recordStop as stopped, noteClears, restartCheck, RUNBOOK, THIS_MACHINE } from './restart-gate.mjs';
import { SIDE_JOBS, OWN_CLOCK, SIDE_LIMIT } from './job-kinds.mjs';
import { slotOrder, markSlotWait, SLOT_WAIT, FAR_HELD, schedule, scheduled, hereFirst, workingRuns, inMode as modeLayout, sideRoom, sideRuns, sideStart, idealPlan, board, usage, mayMove, holdReason, signOf, checkingRuns, fits, readyHold, resumesIntoWork, agentDone, markNoLine } from './router.mjs';
import { placeRun, seats, roomHere, goOn, cells, onCells, takeCell, freeCell, burstOk, limitOf, longestAgentMs, remoteHold } from './place.mjs';
import { mayRun } from './needs.mjs';
import { burstTick, openBurst, noRoomRecheck, WANT } from './burst.mjs';
import { PLACE, HERE, STAYS, BOUND } from '../adapters/agent/remote.mjs';
import { runnerVersion } from '../adapters/agent/here.mjs';
import { cellGone, leaveFar, isAway, burstCells } from '../adapters/agent/cells.mjs';
import { askSheets, putEngine, repoKeysAlarm, repoNamesOf, ASK_NOW, ASK_EVERY_MS } from './sheets.mjs';
import { ringOf, ringText, firstRing } from './ring.mjs';
import { fixCrossings } from './old-links.mjs';
import { buildJobOf, mendHung } from './hung-build.mjs';
import { watchDue, holdsWork, missedLooks, missedDue, answerFindings, sendDeadlines } from './watch.mjs';
import { proofLooks, proveLines } from './proof-watch.mjs';
import { unservedPass } from './filing-check.mjs';
import { passGate } from './pass-gate.mjs';
import { isOpenOutcome } from './board-facts.mjs';
import { HELD_ON, proofWaited, scheduleProofs, proofClockDue, dueProofs, checkEnded, checkFailed, forgetMet } from './proof-schedule.mjs';
import { liveFailed, liveWanted, liveAnswered } from './live-check.mjs';
import { PROOF_JOB, checkStarted, skipCheck, manualEnded } from './proof-read.mjs';
import { settleLoosens } from './proof-why.mjs';
import { answerBuildFindings } from './build-findings.mjs';
import { executeRun, backoff, bundleOf, kindOf, cancelRun, withDeadline } from './runner.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { takeNote, repost, answer, ask, settleUnneeded, trackerCause } from './questions.mjs';
import { parkInTracker } from './status-write.mjs';
import { askFailure, holdFailure, heldFailure } from './failure.mjs';
import { fileFix } from './diagnose.mjs';
import { recordFail, clearStuckAlarms, clearEndedMergeAlarms, releaseOldLookHolds } from './step-fails.mjs';
import { layoutOf, modeOf } from './lanes.mjs';
import { createOutcome, isOutcomeHead, addGoal, keyLines, sendKeys } from './outcomes.mjs';
import { lineLinksStep, LINKS_KEY } from './line-links.mjs';
import { intentOfStage, OPEN_RUN, ENDED_RUN, churned, CLOSED_STAGE, ticketOver } from './stage.mjs';
import { MERGE_LATER } from '../adapters/github.mjs';
import { FILING_JOB, pendingByHolder } from './filing.mjs';
import { REPORT_JOB, reportsDue, reportStarted, wantReport, askConstraints } from './report.mjs';
import { JOB as WATCH_JOB } from './posthog-watch.mjs';
import { CLAUDE_AUTH_TEXT, CLAUDE_CREDIT_TEXT, isGithubLimit, isMachineFault, isPrPace, prTurnCause, isRepoFault, isShortFault, isTrackerLimit, POOL_FAULT_TEXT } from './error-kind.mjs';
import { withEngine } from './proof-typed.mjs';
import { time, holdWait, mendWaits } from './until.mjs';
import { mootCheck, typeWaits, readersOf } from './moot.mjs';
import { oldWaitCheck } from './old-waits.mjs';
import { VERSION } from './update.mjs';
import { recordFault } from './fault-record.mjs';
import { selfTest, selfTestDue, unsavedCuts } from './stops-unsaved.mjs';

// The four answers to a status question, and the meaning each saves for the status (adapters/tracker/core.mjs statusMap).
export const STATUS_ASKED = 'status:asked:';
const STATUS_MEANING = { open: 'open', held: 'held', done: 'closed', dropped: 'cancelled' };
const STATUS_CHOICES = [
  { label: 'open', description: 'Its tickets are built.' },
  { label: 'held', description: 'Its tickets wait and are not built. Nothing is asked again.' },
  { label: 'done', description: 'Its tickets count as finished and are not built.' },
  { label: 'dropped', description: 'Its tickets count as cancelled and are not built.' },
];

const CLAUDE_LOGIN_KEY = 'engine:claude-login', CLAUDE_CREDIT_KEY = 'engine:claude-credit';
const CLAUDE_CREDIT_ALARM = 'Your Anthropic credit balance is empty. Add credit, or sign in with your Claude plan.';
const CLAUDE_LOGIN_ALARM = 'Claude is not signed in. Open Outcome Factory and press Sign in to Claude, or run: outcome-factory claude login';

const OUTAGE_HOLDS = 12; // faults in a row that a step waits out before the engine says so
const OUTAGE_WINDOW_MS = 5 * 60_000; // the same fault on two tickets within this long is an outage
import { ensureWatcher } from './job-watcher.mjs';
import { readMain, lookMain, noteMain, nextMainLook, offRepos, LOOK_GAP_MS } from './main-red.mjs';
import { handTurn, handRepairs, turnHolder, repairTicket, urgentTicket as urgentByTree } from './merge-turn.mjs';
import { spreadAt, SPREAD_MS } from './spread.mjs';
import { auditWrites } from './write-audit.mjs';
import { sleep } from './time.mjs';
// A run that only looks at its wait again holds no slot, but each look is a job process of about 60 MB. After an engine start, or when main
// moved, every waiting run is due at once: 38 looks started in 20 seconds took a Mac to load 73, and the engine gave no answer for 25
// seconds (live, 2026-12-25). So this many looks go at once, and the others follow as each ends. A look older than LOOK_LONG_MS
// (a slow host) no longer counts, so it never holds the others up.
export const LOOKS_AT_ONCE = 8;
export const LOOK_LONG_MS = 60_000;
const JOB_PROCESS = join(dirname(fileURLToPath(import.meta.url)), 'job-process.mjs');
// Virama writes its verdict about every 10 s; one older than three writes means Virama is down, and counts as no verdict.
const VERDICT_FRESH = 30_000;
// After a hot cut, the total rises by 1 only once cool has held this long since the cap last moved. A rise on every cool
// verdict refilled all slots within a minute, the Mac heated again, and the next cut withdrew the new runs: live, 2026-12-19,
// 18 runs withdrawn in three cuts within 7 minutes.
export const HEAT_RISE_MS = 30_000;
// Heat stops a running build only when the machine was hot without a break for this long: live, one urgent build
// was stopped 5 times in 12 minutes by hot spells of 2, 11 and 20 seconds. A hot verdict still holds back new starts at once.
export const HEAT_STOP_MS = 120_000;
// The ticket with the fewest heat stops in the last hour is stopped first, so stops spread; 3 heat stops in an hour raise one alarm.
const HEAT_ALARM_MS = 60 * 60_000, HEAT_ALARM_STOPS = 3;
// The names a heat reason gives each machine: the other machine's meter may give the name the owner calls it.
// A ticket whose runs were withdrawn this many times (a pause excepted: it stops every ticket) raises one alarm: a loop of stops and
// restarts spends agent time and money (live, 2026-12-22: 213 withdrawn builds over 65 tickets in a day, about $160).
export const WITHDRAWN_ALARM = 5;
export { THIS_MACHINE };
// A job's wrapper holds about 100 MB each, 8 or more at once (OSS-6183): V8's young generation grows to 16 MB per half by default and its
// collector runs helper threads, each with its own stacks. One small half and one thread keep the wrapper near the size of its code.
// The wrapper only waits on agents and writes records, so it needs no V8 worker pool. (Never --lite-mode: it switches WebAssembly off,
// and fetch needs it, so a job's first request would fail.)
export const JOB_FLAGS = ['--max-semi-space-size=1', '--single-threaded-gc', '--v8-pool-size=0'];
export const jobArgs = (script, rest) => ['--disable-warning=ExperimentalWarning', ...JOB_FLAGS, script, ...rest];
export const OTHER_MACHINE = 'the other machine';

// Where the heat verdict is read, in order: SwarmJanitor's file, then Virama's until the swap.
export const verdictFiles = (home = homedir()) => [join(home, '.swarmjanitor', 'verdict'), join(home, '.virama', 'verdict')];

// The live heat verdict for the Mac, { verdict: 'hot' | 'cool', stamp: the write's mtime }, or null when the file is unset,
// missing, unreadable, stale or says something else. A list of files is read in order and the first usable verdict wins:
// SwarmJanitor's file first, Virama's old one as the fallback until the swap, so a stale new file never hides a live old one.
export function readVerdict(file, now = Date.now()) {
  if (Array.isArray(file)) {
    for (const f of file) { const v = readVerdict(f, now); if (v) return v; }
    return null;
  }
  if (!file) return null;
  try {
    const { mtimeMs } = statSync(file);
    if (now - mtimeMs > VERDICT_FRESH) return null;
    const v = readFileSync(file, 'utf8').trim();
    return v === 'hot' || v === 'cool' ? { verdict: v, stamp: mtimeMs } : null;
  } catch { return null; }
}

// Free bytes on the volume that holds a path (the nearest folder that exists, so a worktree root not made yet counts).
export function freeBytes(path) {
  let p = path;
  while (!existsSync(p) && dirname(p) !== p) p = dirname(p);
  const s = statfsSync(p);
  return s.bavail * s.bsize;
}

// A read that is still open after this long on the first pass goes on beside the tick (see `slow` in createController).
export const FIRST_PASS_MS = 3000;
export function createController(db0, cfg) {
  // The pass reads the kept rows with no copy (db.shared): read only, and a write to one throws. A job run in this process and an
  // adapter call that keeps the database get db0, whose reads are copies.
  const db = db0.shared ?? db0;
  let { between, lanes = [], slots = 1, sideJobs = SIDE_LIMIT, pools = [], paused = false, runbooks = {}, code = {}, waits = {}, adapters = {}, rules = {}, log = () => {}, policy = {}, ttl = policy.claimTtl ?? DEFAULT_POLICY.claimTtl, guard, awake, recheck = policy.recheck ?? DEFAULT_POLICY.recheck,
    minFreeGb = 5, workDir = '.', disk = () => freeBytes(workDir), heatFile = null, heatRiseMs = HEAT_RISE_MS, heatStopMs = HEAT_STOP_MS, remoteMeter = null, withdrawnAlarm = WITHDRAWN_ALARM } = cfg;
  const pol = k => policy[k] ?? DEFAULT_POLICY[k]; // the one policy: a key the caller leaves out reads the engine default
  // A bounded call that ended, finished or timed out, is progress: the stalled-tick clock (src/intake.mjs tickProgress) restarts, so a tick of many calls is no hung tick.
  const bound = async p => { try { return await withDeadline(() => p, pol('callTimeout'), 'call', undefined, 'transient', { late: true }); } finally { try { const at = Number(db.meta('tick') ?? 0); if (!at || db.now() - at > 30_000) db.meta('tick', db.now()); } catch { /* the clock is a courtesy */ } } }; // a fresh mark is left alone, so a quiet tick writes nothing
  const configure = next => { ({ lanes = lanes, slots = slots, sideJobs = sideJobs, pools = pools, paused = paused, runbooks = runbooks } = next); reconfigured = true; db.wake(); };
  const proc = cfg.process ?? null;
  // The shared watcher: started on the first job and on each tick while the switch is on, so one that died is started again.
  // cfg.watcher: { dir, on() } (bin/of.mjs); none, or a fault reading the switch, keeps each job's own watcher.
  const sharedWatcher = () => { try { return proc && cfg.watcher?.on() ? ensureWatcher(cfg.watcher.dir) : null; } catch { return null; } };
  const live = new Map(); // run id -> { done: Promise, child? }
  const hashes = new WeakMap(); // a runbook -> the hash of its bundle and the runbooks under it (hashOf)
  let farWas = null; // the other machine's last hold, logged when it changes
  const mayAnswers = new Map(); // run id -> what mayGo answered it in the last pass (nextDue reads it, and plans nothing of its own)
  const PICK_WAIT = 'pickwait:'; // ticket -> when a pick first left a slot to waiting runs: its own wait, so older waits go first
  const leftSaid = new Map(); // ticket -> the last 'leaves a free slot' state said for it, so the line comes once for each ticket and state
  let engineAt = 0, sheetAt = 0, sheetBusy = false, sheetSig = null, runnerVer = null; // the last ask of the sheets (src/sheets.mjs), whether one runs now, the remote settings it saw, the job runner's version
  let runnerAt = 0; // when the job runner's version was last read: every 10 minutes (adapters/agent/here.mjs)
  // The first pass after a start must not wait for slow reads: a read that is not done after FIRST_PASS_MS goes on beside the tick, and
  // the resumes and starts go ahead from the stored state (OSS-4916). The same call is never made twice at once: a later tick waits for
  // the one still running. The time of each read is logged once, with the first start or resume.
  const startedAt = Date.now(), reads = {}, slowOpen = new Map();
  let passes = 0, firstLogged = false;
  const slow = (name, make) => {
    let p = slowOpen.get(name);
    if (!p) {
      const t = Date.now();
      // After a read that ran, the requests that wait run before the next part (the gap named after it).
      p = Promise.resolve().then(make).then(async v => { await gap(`after ${name}`); return v; }).finally(() => { slowOpen.delete(name); if (!firstLogged) reads[name] = Date.now() - t; });
      slowOpen.set(name, p); p.catch(() => {});
    }
    if (passes > 1) return p;
    // One budget for the whole first pass, counted from the start: 50 reads of 1 s each must not add up to 50 s.
    const left = Math.max(0, FIRST_PASS_MS - (Date.now() - startedAt));
    const nap = sleep(left, { unref: true });
    return Promise.race([p, nap]).finally(nap.stop);
  };
  const sayFirst = what => {
    if (firstLogged) return; firstLogged = true;
    const done = Object.entries(reads).map(([k, v]) => `${k} ${v} ms`), open = [...slowOpen.keys()];
    log(`first ${what} ${Date.now() - startedAt} ms after the engine started; reads: ${done.join(', ') || 'none'}${open.length ? `; still running: ${open.join(', ')}` : ''}`);
  };
  let trackerUp = 0; // when the tracker last answered with no limit in force (trackerTick)
  const chores = new Map(); // event key -> the note being read
  // At most NOTE_READS note reads run at once; the rest wait their turn in the order they came. A read's own time limit
  // starts when the read starts (the adapter's call), never while it waits here, and a waiting read holds no tick.
  const NOTE_READS = 2, readQueue = []; let readsNow = 0;
  const readNote = (note, question) => new Promise((ok, no) => {
    readQueue.push(() => { readsNow++; Promise.resolve().then(() => adapters.agent.interpret(note, question)).then(ok, no).finally(() => { readsNow--; nextRead(); }); });
    nextRead();
  });
  const nextRead = () => { while (readsNow < NOTE_READS && readQueue.length) readQueue.shift()(); };
  const owner = cfg.owner ?? `controller:${process.pid}:${randomUUID().slice(0, 8)}`;
  let seq = 0;
  let stopping = false;
  // A laptop sleep or a clock step moves the wall clock (which claims use) but not the monotonic one, so healthy claims look lapsed
  // for one beat: past `clockJump`, no claim is reclaimed or killed until a ttl has passed.
  const mono = cfg.mono ?? (() => performance.now());
  const clockJump = pol('clockJump');
  let lastWall = null, lastMono = null, graceUntil = 0;
  // When the engine last came out of a pause: a look that fell due during the pause is not late (src/watch.mjs lookLate).
  // The parts that start nothing run when their tables change, and all of them on the full check (cfg.gates false: on every pass).
  const fullCheck = passGate(db, { off: cfg.gates === false, log });
  let reconfigured = false;
  let wasPaused = paused, resumed = 0, ringsRead = false, moved = false;
  const pausedUntil = () => db.capacityUntil() ?? 0;
  // At start, a new engine version runs each step held on a failure once more (src/until.mjs).
  const mend = (() => { try { return mendWaits(db, { version: cfg.version === undefined ? VERSION : cfg.version }); } catch (e) { return { error: e.message ?? e, rerun: [] }; } })();
  // Each wait names its thing, typed (src/thing.mjs): one stored before that gets it from its `until`; one with none runs its step once.
  try { const typed = typeWaits(db); if (typed.once.length) log(`waits: ${typed.once.length} named no thing that can end them and run their step once`); } catch (e) { log(`waits not typed: ${e.message ?? e}`); }
  if (mend.error || mend.rerun.length) log(mend.error ? `waits not mended: ${mend.error}` : `waits: ${mend.rerun.length} held on a failure run again for this version`);
  const gate = cfg.onGate ?? (() => {});
  db.on('change', k => { if (k === 'gate') gate(); });
  let tmpSwept = false;
  const unswept = new Set(JSON.parse(db.meta('unswept') ?? '[]'));
  const keepUnswept = () => db.meta('unswept', unswept.size ? JSON.stringify([...unswept]) : null);
  // A folder that could not be cleared is tried again after a minute, then after twice as long each time, up to an hour: each try saves the
  // branch with a push, and a push that a hook refuses uses the turn of every other push. A restart of the engine tries once at once.
  const SWEEP_AGAIN_MS = 60_000, SWEEP_AGAIN_MAX_MS = 3_600_000;
  // The sweep of one pass starts no further removal after this long; the rest wait for the next pass. A pass starts and resumes nothing
  // while it sweeps, and 168 ended runs held every start for more than 5 minutes (live, 2026-12-26).
  const SWEEP_PASS_MS = cfg.sweepPassMs ?? 10_000;
  const sweepLater = new Map(); // run id -> { wait, at }: the last wait, and when the next try is due
  function handle(ev) {
    const p = ev.payload;
    if (ev.type === 'ticket.upsert') {
      // The tracker states intent only: open, held (a state the config does not map), closed or cancelled. A stage
      // name stands for its intent; 'running' and 'waiting' are only open, since a run makes them. A payload with both
      // (a whole ticket row) states its intent by a stage that differs from the stored one.
      // A ticket the adapter refuses (such as two repo labels) is kept with no job; the reason is a finding, once.
      // A repo the ticket schema cannot hold (a slash, a space) in an event stored before the adapter refused it would fail every retry:
      // it is no repository, and the reason is a finding, as for a bad label read now (adapters/tracker/core.mjs).
      const badRepo = typeof p.repo === 'string' && !/^[A-Za-z0-9_.-]+$/.test(p.repo) ? p.repo : null;
      const { stage, refused: said0, unmapped, repo: _repo, ...rest0 } = p;
      const refused = said0 ?? (badRepo !== null ? `repo label ${JSON.stringify(badRepo.slice(0, 60))} is no repository name` : undefined);
      const rest = badRepo !== null ? { ...rest0, job: null } : { ...rest0, ...(p.repo !== undefined ? { repo: p.repo } : {}) };
      const prior = db.ticket(p.id), { stage: before, parent: was } = prior ?? {};
      // A move to another parent can make the ticket's links, and those of the tickets under it, cross two outcomes (fixCrossings).
      if (before !== undefined && p.parent !== undefined && (p.parent ?? null) !== (was ?? null)) moved = true;
      const said = stage !== undefined && (p.intent === undefined || stage !== before);
      const t = { ...rest, ...(said ? { intent: intentOfStage(stage) } : {}), source: ev.source };
      // A link new from the tracker that would make outcomes wait on each other is reported on the ticket, not applied.
      const had = db.ticket(p.id)?.blockers ?? [];
      if (Array.isArray(t.blockers) && t.blockers.some(b => !had.includes(b))) {
        let all = db.tickets().map(x => (x.id === p.id ? { ...x, ...t, blockers: had.filter(b => t.blockers.includes(b)) } : x));
        if (!all.some(x => x.id === p.id)) all.push({ ...t, blockers: [] });
        t.blockers = t.blockers.filter(b => {
          const ring = had.includes(b) ? null : ringOf(all, p.id, b);
          if (ring) db.addEntry({ ticket: p.id, kind: 'finding', key: `ring:${p.id}:${b}`, body: { error: `${p.id} waits on ${b} in the tracker, and the engine does not apply it: ${ringText(ring)}. Remove the link in the tracker.` } });
          else all = all.map(x => (x.id === p.id ? { ...x, blockers: [...x.blockers, b] } : x));
          return !ring;
        });
      }
      // A build under an outcome that gained a sub-ticket stays a build, and its sub-outcome moves to the round (src/hung-build.mjs).
      const parentJob = adapters.tracker?.parentJob ?? 'review', stays = buildJobOf(db, t, prior, { parentJob, runbooks });
      if (stays) { t.job = stays; if (t.signed) t.signed = false; }
      if (isOutcomeHead({ ...db.ticket(p.id), ...t }, runbooks)) createOutcome(db, t, { job: adapters.tracker?.parentJob });
      else db.upsertTicket(t);
      markHandPark(db, p.id, prior); // a started ticket a person moved to Backlog: asked about after a day only (src/hand-park.mjs)
      if (refused) db.addEntry({ ticket: p.id, kind: 'finding', body: { error: refused }, key: `refused:${p.id}:${refused}` });
      if (unmapped) askStatus(p.id, ev.source, unmapped);
      // A stopped ticket the tracker moves to a state mapped to 'ready' starts again; an "In Progress" echo does not.
      if (stage === 'ready' && before === 'stopped') db.reopen(p.id, ev.source);
      if (stays && db.children(p.id).some(c => c.kind !== 'gate' && c.job === parentJob)) return mendHung(db, adapters.tracker, p.id, parentJob).then(() => null);
    }
    if (ev.type === 'cancel') {
      try { cancelRun(db, p.run, { cause: p.cause ?? null, person: p.person === true }); } catch (e) { if (!e.apiError) throw e; }
      // A cancel with no engine cause parks the ticket: one comment, and Backlog in the tracker (a failed write is tried again with the event).
      const run = db.run(p.run);
      if (run && !p.cause) return parkInTracker({ db, tracker: adapters.tracker, run }).then(() => null);
    }
    if (ev.type === 'report') { const r = wantReport(db, ev.ticket, { preview: p?.preview === true }); if (r.error) throw new Error(r.error); }
    if (ev.type === 'restart') { // a tracker ticket's reopen is a status the push writes
      if (db.ticket(ev.ticket)?.stage === 'done' && p?.note) {
        db.reopenDone(ev.ticket, adapters.tracker?.name);
        db.addEntry({ ticket: ev.ticket, kind: 'note', body: { text: p.note, read: null }, key: `n:${ev.ticket}:${ev.key}` });
      } else db.reopen(ev.ticket, adapters.tracker?.name);
    }
    if (ev.type === 'answer' && answer(db, ev.ticket, p)) mapAnswered(ev.ticket, p.round);
    else if (ev.type === 'answer') db.addEntry({ ticket: ev.ticket, kind: 'note', body: { text: [p.choice, p.text].filter(Boolean).join(': '), read: null }, key: `n:${ev.ticket}:${ev.key}` });
    if (ev.type === 'goal') addGoal(db, p, { id: ev.ticket, job: adapters.tracker?.parentJob, machines: withEngine(rules.filing?.machines) });
    // A finished run of a repository's required check on its base branch: a red main is rerun, then repaired (src/main-red.mjs).
    if (ev.type === 'check.finished') {
      const hub = adapters.githubs?.find(h => String(h.slug).toLowerCase() === String(p.repo).toLowerCase());
      if (hub && !p.prs?.length) return readMain(mainCtx(hub), ev);
    }
    // A note is read by the agent only on a ticket the engine works (an open question or a run of its own), and never when the
    // tracker sent it: a tracker comment answers and instructs nothing, so one stored before is kept as it is. A read costs an agent call.
    const worked = t => db.openQuestion(t) || db.runsOf(t).length > 0;
    if (ev.type === 'note' && ev.ticket && ev.source !== 'chat' && (ev.source === adapters.tracker?.name || !worked(ev.ticket))) {
      db.addEntry({ ticket: ev.ticket, kind: 'note', body: { text: p.text, read: null }, key: `n:${ev.ticket}:${ev.key}` });
      return null;
    }
    return ev.type === 'note' && ev.ticket
      ? takeNote(db, ev.ticket, { id: ev.key, text: p.text, source: ev.source, thread: p.thread ?? null }, { interpret: adapters.agent?.interpret && readNote, reply: adapters })
      : null;
  }

  // A tracker status nothing maps holds its tickets. The owner is asked once for each status, in the app, what it means; the
  // question goes on the first ticket in that status with no other question open, and every later ticket in it waits on that
  // same question. The answer is saved as a status override, the one Settings > Statuses writes (`cfg.mapStatus`). A question
  // that closed with no answer (its ticket left the status and closed) is asked again on the next ticket seen in the status.
  function askStatus(ticket, source, name) {
    const key = `${STATUS_ASKED}${source}:${name}`;
    const at = db.kv(key);
    if (at && db.entries(at, 'question').some(q => q.body?.status?.name === name && (db.openQuestion(at)?.round === q.round || db.entries(at, 'answer').some(a => a.round === q.round)))) return;
    const round = ask(db, ticket, { text: `What does the status "${name}" mean?`, choices: STATUS_CHOICES, status: { source, name }, need: { kind: 'ticket' }, suggestion: 'held',
      evidence: `${ticket} is in the status "${name}", which no setting maps, so the engine holds every ticket in it and builds none.` });
    if (db.entries(ticket, 'question').find(q => q.round === round)?.body?.status?.name === name) db.kv(key, ticket);
  }
  function askRing() {
    const r = firstRing(db.tickets()), key = r && `ring:${r.waiter}:${r.blocker}`;
    if (!r || db.kv(key)) return;
    ask(db, r.outcomes[0], { need: { kind: 'ticket' }, text: `Remove the link: ${r.waiter} waits on ${r.blocker}?`, suggestion: `Remove the link in the tracker: ${r.waiter} is blocked by ${r.blocker}.`,
      evidence: `${ringText(r)}: the waits run ${r.path.join(' → ')} → ${r.blocker}, so no ticket on the ring can finish. Without this one link no outcome waits on another in a ring.` });
    db.kv(key, String(db.now()));
  }
  function mapAnswered(ticket, round) {
    const { status } = db.entries(ticket, 'question').find(q => q.round === round)?.body ?? {};
    const meaning = STATUS_MEANING[db.entries(ticket, 'answer').find(a => a.round === round)?.body?.choice];
    if (!status || !meaning) return;
    try { cfg.mapStatus?.(status.name, meaning); } catch (e) { log(`the status "${status.name}" is not saved: ${e.message}`); }
  }

  // When each look that still counts stops counting, the first one first (LOOKS_AT_ONCE).
  const looksGoing = () => [...live.values()].filter(h => h.look && h.look + LOOK_LONG_MS > db.now()).map(h => h.look + LOOK_LONG_MS).sort((a, b) => a - b);
  let looksWait = false; // a look that is due waits for one that goes (nextDue)

  function launch(runId, look = false) {
    sayFirst('job start or resume');
    awake?.acquire();
    const launched = db.now();
    const handle = { look: look ? launched : 0 }; // this launch's own entry: an end acts on the run only while the entry is still this one
    if (!proc) {
      const done = executeRun(db0, runId, { runbooks, code, waits, adapters, rules, policy }, { ttl, stopping: () => stopping, log })
        .then(res => ({ lost: res?.state === 'lost' }), e => { log(`${runId} ${e.message ?? e}`); return { fault: true }; }) // a job process exits 2 on the same throw
        .then(({ lost, fault }) => {
          const mine = live.get(runId) === handle;
          if (mine) live.delete(runId);
          awake?.release();
          if (mine && !lost) settleExit(runId, launched, fault ? 2 : 0, null);
          db.wake();
        });
      handle.done = done; live.set(runId, handle);
      return;
    }
    const args = jobArgs(JOB_PROCESS, ['--db', proc.db, '--run', runId, '--engine', proc.engine, '--ttl', String(ttl)]);
    if (policy.jobKill != null) args.push('--kill-grace', String(policy.jobKill));
    if (proc.config) args.push('--config', proc.config);
    // Its own process group, so a cancel also stops what the step started (an agent, a shell).
    // While the trial switch `watcher` is on, the job tells the one shared watcher (src/job-watcher.mjs) what it starts.
    const sock = sharedWatcher();
    const child = spawn(proc.node ?? process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'], detached: true, ...(sock && { env: { ...process.env, OF_WATCHER: sock } }) });
    const done = new Promise(ok => {
      let ended = false;
      // 'exit' and a spawn 'error' (EAGAIN, ENOMEM, EMFILE: no 'exit' follows) take the same died-before-start path, once.
      const onEnd = (code, signal) => {
        if (ended) return;
        ended = true;
        const mine = live.get(runId) === handle;
        if (mine) live.delete(runId);
        awake?.release();
        try { if (mine) settleExit(runId, launched, code, signal); }
        catch (e) { log(`${runId} job end not recorded: ${e.message ?? e}`); } // a locked or full database must not escape an event callback
        try { db.wake(); } catch {} // the slot is free and the claim has lapsed: the engine's own writes do not touch the wake file
        ok({ code, signal });
      };
      child.on('exit', onEnd);
      child.on('error', e => { log(`${runId} job did not start: ${e.message ?? e}`); onEnd(e.code ?? 'spawn-error', null); });
    });
    handle.done = done; handle.child = child; live.set(runId, handle);
  }

  function settleExit(runId, launched, code, signal) {
    const run = db.run(runId);
    if (run?.state === 'cancelling') settleCancel(run);
    else if (run && run.state !== 'running') db.clearAlarm(`start:${runId}`); // it moved on (a wait): the count starts again
    else if (run?.state === 'running') {
      // The job died: let its claim lapse so the next tick resumes the run. A job that died before any step wrote (a full disk, a newer
      // schema, a crash at load) is counted: it resumes after a growing wait, then fails the run. Exit 2 is a local fault: it backs off and
      // counts. Exit 3: the job could not load (a half-edited runbook), the environment's fault: no run is charged, and one global count
      // sets a growing wait for every run.
      const localFault = code === 2;
      if (code === 3) {
        const g = db.alarmed('engine:load').count + 1;
        const wait = backoff(g, pol('stepBackoff'), pol('stepBackoffMax'));
        db.moveRun(runId, ['running'], 'running', { claimUntil: db.now() + wait });
        db.alarm({ key: 'engine:load', text: `a job could not load: the runs resume after a growing wait and are not charged`, until: db.now() + wait, cause: 'job-load' });
        log(`${runId} job could not load (fault ${g}); resumes in ${Math.round(wait / 1000)} s, not charged to the run`);
        return;
      }
      const wrote = db.runSteps(runId).some(s => s.at >= launched);
      const progressed = wrote && !localFault;
      let n = 0;
      if (progressed) { db.clearAlarm(`start:${runId}`); db.clearAlarm('engine:load'); } // a job that wrote steps shows the loader works again
      else n = db.alarm({ key: `start:${runId}` });
      if (n >= pol('startFails')) {
        const error = `job ${runId} died ${n} times ${wrote ? 'on a local fault' : 'before any step wrote'} (${signal ?? code})`;
        log(error);
        askStartFail(run, error);
      } else {
        const wait = backoff(n, pol('stepBackoff'), pol('stepBackoffMax'));
        db.moveRun(runId, ['running'], 'running', { claimUntil: n ? db.now() + wait : 0 });
        log(`${runId} job ended (${signal ?? code}); resumes ${n ? `in ${Math.round(wait / 1000)} s` : 'next tick'}`);
      }
    }
  }

  // A job that keeps dying at start, after its startFails tries, takes the route of a break with no cause found (src/runner.mjs
  // unknownFault): one engine fix is filed through fileFix (src/diagnose.mjs), the run is withdrawn and the ticket waits on the fix.
  // Only with no place to file it asks the owner like a failed step (src/failure.mjs): the run waits on "Try again" or "Drop it", and
  // only "Drop it" ends it as failed. The step is held first, so a question that cannot be stored still waits, with an alarm.
  function askStartFail(run, error) {
    let rb; try { rb = db.runbookOf(run.id) ?? runbooks[run.job]; } catch {} // a runbook that cannot load names no step
    const sid = db.runSteps(run.id).filter(s => ['failed', 'running', 'waiting'].includes(s.state)).at(-1)?.id ?? (rb?.steps?.[0] ? `${rb.id}/${rb.steps[0].id}` : `${run.job}/runbook`);
    const at = { ticket: run.ticket, run: run.id, sid, error };
    // The second source and the record of the start that keeps failing (src/fault-record.mjs); neither can stop the hold below.
    const starts = db.keyed(`fault:${run.id}:${sid}:start`).length + 1;
    try { db.addEvent({ key: `engine:step.failed:${run.id}:${sid}:start${starts}`, source: 'engine', type: 'step.failed', ticket: run.ticket, payload: { run: run.id, step: sid } }, { handled: true }); } catch (e) { log(`${run.id} start failure event not written: ${e.message ?? e}`); }
    recordFault(db, { code: 'start-fail', ticket: run.ticket, run: run.id, sid, error, key: `fault:${run.id}:${sid}:start${starts}` });
    recordFail(db, at);
    const word = heldFailure(db, at);
    db.clearAlarm(`start:${run.id}`); // a "Try again" counts its starts again
    if (word === 'drop') { db.moveRun(run.id, ['running'], 'failed'); return; }
    // Held until the fix is filed or the question is stored; if neither comes, holdFailure gives the hold its growing time.
    if (word === 'ask') db.setStep(run.id, sid, 'waiting', { failure: { error, kind: null, class: null }, until: time(db.now() + holdWait(1, recheck)) });
    db.moveRun(run.id, ['running'], 'waiting');
    if (word !== 'ask') return;
    const key = `start-ask:${run.id}`;
    const found = { where: 'engine', kind: 'start-fail', cause: `The job of the run died ${pol('startFails')} times at start, each after a longer wait: ${error}` };
    const fileOrAsk = async () => {
      const fix = await fileFix(db, { ...at, found }, adapters, rules);
      if (fix) db.moveRun(run.id, ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'fix' });
      else await askFailure(db, { ...at, cause: found.cause }, adapters, rules);
    };
    chores.set(key, fileOrAsk()
      .catch(e => { log(`${run.id} failure not asked: ${e.message ?? e}`); try { holdFailure(db, at, e); } catch {} })
      .finally(() => { chores.delete(key); try { db.wake(); } catch {} }));
  }

  function signal(child, sig, group) {
    try { process.kill(group ? -child.pid : child.pid, sig); } catch { try { child.kill(sig); } catch {} }
  }

  function settleCancel(run) {
    db.moveRun(run.id, ['cancelling'], 'cancelled');
    log(`${run.ticket} cancelled`);
    db.wake();
  }

  // One entry for each stop of a run, on its ticket (key saved:<run>:<n>): what the save of a stopped run did (adapters/agent/save-work.mjs).
  // A save that was not whole writes none: it throws, so the folder is kept, the saved:<run> alarm is raised and the sweep saves again.
  // A second save of the same stop writes none.
  // A run with no worktree and no folder has no work to keep: its save is an empty whole one (a run that is done has none to write).
  const NOTHING = { head: null, files: [], leftOut: [], kept: null, commits: [], whole: true };
  function recordSaved(r, saved, cause) {
    if (saved === null && r.state !== 'done') {
      // The run's own end already saved and removed the folder: its result stands in for the sweep's empty one.
      try { saved = JSON.parse(db.kv(`finished:${r.id}`) ?? 'null'); } catch { saved = null; }
      saved ??= NOTHING;
    }
    // A stop on another machine whose work is not known to be kept writes its entry too, marked `whole: false` (saved.record).
    if (!saved) return;
    if (!saved.whole && !saved.record) {
      const left = (saved.files ?? []).filter(f => f.where === 'failed').map(f => f.path).slice(0, 5).join(', ');
      throw Object.assign(new Error(`the work of ${r.id} could not be saved whole${saved.kept ? `; its folder ${saved.kept} is kept` : ''}${left ? `: ${left}` : ''}`), { saved });
    }
    const sig = JSON.stringify([saved.head, saved.files, saved.leftOut, saved.job ?? null, saved.whole]);
    // The same work saved again is written once for each stop: a run saved, resumed and stopped again needs a whole save after that stop.
    if (db.kv(`savedSig:${r.id}`) === sig) {
      const cut = db.entries(r.ticket, 'stopped').filter(e => e.body?.run === r.id).reduce((m, e) => Math.max(m, e.at), -Infinity);
      if (db.entries(r.ticket, 'saved').some(e => e.body?.run === r.id && e.body.whole === true && e.at >= cut)) return;
    }
    const n = db.raw.prepare('SELECT count(*) c FROM entries WHERE ticket=? AND key LIKE ?').get(r.ticket, `saved:${r.id}:%`).c + 1;
    const end = r.ended ?? db.now(), by = r.withdrawn_by;
    db.addEntry({ ticket: r.ticket, kind: 'saved', key: `saved:${r.id}:${n}`, body: { run: r.id, cause: cause ?? (by ? `withdrawn:${by}` : r.end_reason ?? r.state), head: saved.head, files: saved.files, leftOut: saved.leftOut, kept: saved.kept, commits: saved.commits,
      machine: saved.machine ?? hostname(), minutes: Math.round(Math.max(0, end - (r.started ?? end)) / 6000) / 10, tokens: r.tokens ?? 0, whole: saved.whole === true,
      ...(saved.remote && { remote: saved.remote }) } });
    db.kv(`savedSig:${r.id}`, sig);
    db.kvDelete(`finished:${r.id}`);
  }
  // A run that goes on under its own id (a shutdown, a restart, a crash) keeps its worktree: the commit, the copies and the entry only.
  async function saveKept(r, cause) {
    if (!adapters.agent?.save) return;
    try { recordSaved(r, await bound(adapters.agent.save({ run: r.id, db: db0, ticket: db0.ticket(r.ticket) ?? { id: r.ticket } })), cause); db.clearAlarm(`saved:${r.id}`); }
    catch (e) {
      // A save that outlasts the call limit (a folder of gigabytes) is no fault: the stop stays unsaved and saveAfterStops saves it again, with a back-off.
      log(`${r.id} work not saved: ${e.message ?? e}`); if (!isPrPace(e) && !e?.late) db.alarm({ key: `saved:${r.id}`, ticket: r.ticket, text: `${r.ticket}: the work of an interrupted run could not be saved whole. ${e.message ?? e}` }); }
  }

  // Every stop of a run that is not live gets a whole save after it, whatever path wrote the stop (a step limit, a pause, a fix, a person,
  // a restart, a shutdown or a kill): a stop with no whole save after it is found here, once a minute, and saved again. When the work is
  // gone or unchanged, the run's last whole save stands in, so the record names the same head, files and leftOut (src/stops-unsaved.mjs).
  // It runs beside the tick: a folder of 2 GB took longer than the call's limit, was tried again a minute later, and each try held every
  // start for 2 minutes (live, 2026-12-26). The tick waits SAVE_WAIT for it at most, and a save that failed waits 10 minutes, then twice
  // as long each time, 6 hours at most.
  const SAVE_WAIT = 3000, saveLater = new Map(); // run -> { n, at }
  let stopsSavedAt = -Infinity, savingStops = null;
  async function savesBeside() {
    savingStops ??= saveAfterStops().catch(e => log(`saves after a stop failed: ${e.message ?? e}`)).finally(() => { savingStops = null; });
    const wait = sleep(SAVE_WAIT);
    await Promise.race([savingStops, wait]);
    wait.stop();
  }
  async function saveAfterStops(max = 8) {
    if (!adapters.agent?.save || db.now() < stopsSavedAt + 60_000) return;
    stopsSavedAt = db.now();
    const latest = new Map();
    for (const c of unsavedCuts(db)) latest.set(c.body.run, c);
    let n = 0;
    for (const [id, c] of latest) {
      const r = db.run(id);
      if (!r || live.has(id) || n >= max || db.now() < (saveLater.get(id)?.at ?? 0)) continue;
      const prior = db.entries(r.ticket, 'saved').filter(e => e.body?.run === id && e.body.whole === true).at(-1)?.body;
      // An ended run the sweep has yet to look at is the sweep's (its own save names the cause); one it passed with no whole save is saved here.
      if (!prior && ENDED_RUN.includes(r.state) && (unswept.has(id) || (r.ended ?? 0) >= Number(db.meta('swept_at') ?? db.now() - pol('sweepLookback')))) continue;
      n++;
      try {
        const ended = ENDED_RUN.includes(r.state);
        let fresh = ended ? null : await bound(adapters.agent.save({ run: id, db: db0, ticket: db0.ticket(r.ticket) ?? { id: r.ticket } }));
        if (!fresh || (fresh.whole && !fresh.head && !(fresh.files ?? []).length && !fresh.kept)) fresh = prior ? { head: prior.head, files: prior.files, leftOut: prior.leftOut, kept: prior.kept, commits: prior.commits, machine: prior.machine, whole: true } : NOTHING;
        // An ended run with no earlier whole save: its finished:<run> result, else an empty whole save (recordSaved).
        if (live.has(id)) continue; // it went on while its work was saved: its next stop saves it
        recordSaved(r, ended && !prior ? null : fresh, c.body.reason);
        db.clearAlarm(`saved:${id}`); // a save that raised the alarm (the sweep, an interrupted run's) is mended by this one
        saveLater.delete(id);
      } catch (e) {
        const n = (saveLater.get(id)?.n ?? 0) + 1;
        saveLater.set(id, { n, at: db.now() + Math.min(360, 10 * 2 ** (n - 1)) * 60_000 });
        log(`${id} save after its stop failed: ${e.message ?? e}`);
      }
    }
  }

  // A saved:<run> alarm outlives the retry that raised it: the retry's memory is lost at a restart, and a stop older than a day is no
  // longer looked at. It is cleared when the run's ticket is over (its kept folder goes with it) or the run has a saved entry after its
  // last stop, a refused push recorded once as not whole included: nothing retries those, so nothing else would clear it.
  function clearMendedSaves() {
    for (const a of db.alarms()) {
      const id = /^saved:([^:]+)$/.exec(a.key)?.[1];
      if (!id || !(a.count > 0) || live.has(id)) continue;
      const r = db.run(id);
      if (!r) continue;
      const t = db0.ticket(r.ticket), cut = db.entries(r.ticket, 'stopped').filter(e => e.body?.run === id).reduce((m, e) => Math.max(m, e.at), -Infinity);
      if (ticketOver(t) || db.entries(r.ticket, 'saved').some(e => e.body?.run === id && e.at >= cut)) db.clearAlarm(a.key);
    }
  }

  async function sweep() {
    await savesBeside();
    clearMendedSaves();
    if (!adapters.agent?.finish) return;
    const since = Number(db.meta('swept_at') ?? db.now() - pol('sweepLookback')), mark = db.now();
    // A done run is here too: its job may have died between the end of the run and the removal.
    const runs = new Map(db.runsEndedSince(since).map(r => [r.id, r]));
    for (const id of unswept) { const r = db.run(id); if (r) runs.set(id, r); }
    const t0 = Date.now();
    for (const r of runs.values()) {
      if (Date.now() - t0 >= SWEEP_PASS_MS) { unswept.add(r.id); continue; }
      if (live.has(r.id)) { unswept.add(r.id); continue; } // a run cancelled inside its job is still live here: look again, never move swept_at past it
      if (db.now() < (sweepLater.get(r.id)?.at ?? 0)) { unswept.add(r.id); continue; }
      try { recordSaved(r, await bound(adapters.agent.finish({ run: r.id, db: db0, done: r.state === 'done', ticket: db0.ticket(r.ticket) ?? { id: r.ticket } }))); db.clearAlarm(`saved:${r.id}`); unswept.delete(r.id); sweepLater.delete(r.id); }
      catch (e) {
        const wait = Math.min(2 * (sweepLater.get(r.id)?.wait ?? SWEEP_AGAIN_MS / 2), SWEEP_AGAIN_MAX_MS);
        sweepLater.set(r.id, { wait, at: db.now() + wait });
        unswept.add(r.id); log(`${r.id} worktree not removed: ${e.message ?? e}`);
        if (e?.saved || /could not be saved/.test(String(e?.message))) db.alarm({ key: `saved:${r.id}`, ticket: r.ticket, text: `${r.ticket}: the work of a stopped run could not be saved whole, so its folder is kept and the sweep tries again. ${e.message ?? e}` });
      }
    }
    keepUnswept();
    db.meta('swept_at', mark); // after the runs are handled and the failed ones kept: a crash before this repeats the sweep, it never forgets a run
  }

  // Runs that a job from an earlier engine process still holds (an update handed them over): the machine stays
  // awake for them too, and they are left alone while their claim holds.
  let adoptedAwake = false;
  function holdAdopted() {
    const held = db.runsIn('running').some(r => r.claim_until >= db.now() && !live.has(r.id));
    if (held !== adoptedAwake) { adoptedAwake = held; held ? awake?.acquire() : awake?.release(); }
  }

  const inMode = m => modeLayout(layoutOf(lanes, slots, pools), m);

  // The heat cap: while a machine's fresh verdict says hot, its own slots drop by 1 for each new verdict at
  // least heatRiseMs after the last cut, down to 1; while it says cool, they rise by 1 once cool has held heatRiseMs since the cap last
  // moved (a hot verdict restarts that wait), back to its Settings slots. No verdict, or a stale one, applies no cap. A step is taken
  // once per verdict write, not per tick: an event-driven tick can come many times a second, and would cut the slots to 1 on one hot
  // reading. The cap only holds back starts and resumes into a slot of that machine, and the withdraw plan stops the lowest-ranked runs
  // there over its cap, keeping their commits. A run with a pull request still finishes.
  // A cut also waits heatRiseMs after the last cut: the verdict holds hot for its own hold time, so the writes that follow a cut
  // cannot show what it freed, and a cut on each 10 s write withdrew 3 to 7 builds in one short memory spike, each started again
  // a minute or two later (live, 2026-12-21: about 150 builds in a day).
  // Each machine's reading limits only its own slots: the engine machine's verdict file caps its local slots (the
  // whole total with remote slots off), and the other machine's meter (its `thermal`, src/meters.mjs readRemote) caps the remote
  // slots, beside its load guard. One cap for the whole factory let heat here hold back starts there and withdraw its builds (live,
  // 2026-12-22: the total went from 11 to 6, and four builds were withdrawn for heat). A Railway cell has no heat rule.
  // since and last: the first and the latest stamp of the hot verdicts in a row; a cool verdict or no verdict ends the row.
  const stepper = () => ({ cap: null, stamp: null, moved: null, cut: null, hot: false, since: null, last: null });
  const here = stepper(), there = stepper();
  function step(h, v, settings) {
    if (!v) { h.cap = null; h.moved = null; h.cut = null; h.since = null; }
    else if (v.stamp !== h.stamp) {
      const was = h.cap;
      if (v.verdict === 'hot') { h.since ??= v.stamp; h.last = v.stamp; } else h.since = null;
      if (v.verdict === 'hot') { if (h.cut == null || v.stamp - h.cut >= heatRiseMs) { h.cap = Math.max(1, (h.cap ?? settings) - 1); h.cut = v.stamp; } }
      else if (h.cap != null && (h.moved == null || v.stamp - h.moved >= heatRiseMs)) h.cap = h.cap + 1 >= settings ? null : h.cap + 1;
      if (h.cap !== was || v.verdict === 'hot') h.moved = v.stamp;
    }
    if (h.cap != null && h.cap > settings) h.cap = null; // Settings lowered below the cap: Settings rules
    h.stamp = v?.stamp ?? null;
    h.hot = v?.verdict === 'hot' || h.cap != null;
  }
  let farMeter = null; // the other machine's last meter, read once a tick (readFar)
  async function readFar() {
    farMeter = adapters.agent?.remoteSlots && remoteMeter ? await bound(Promise.resolve().then(remoteMeter)).catch(e => { log(`remote meter not read, nothing held: ${e.message ?? e}`); return null; }) : null;
  }
  // The other machine's hot or cool verdict from its meter, or null when it gives none or the meter is older than three of its periods.
  const farVerdict = (m, now) => (m?.thermal && now - m.asOf <= 3 * (m.everySec ?? 15) * 1000 ? { verdict: m.thermal.state, stamp: m.asOf } : null);
  // The Settings slots of each machine and the slots each may fill now: { local, remote, localCap, remoteCap }.
  function machineSlots() {
    const total = layoutOf(lanes, slots, pools).total, far = adapters.agent?.remoteSlots ?? null;
    const local = far ? Math.max(0, total - far.slots) : total, remote = far ? limitOf(db, 'remote', far.slots) : 0;
    return { local, remote, localCap: here.cap ?? local, remoteCap: there.cap ?? remote };
  }
  function checkHeat() {
    const far = adapters.agent?.remoteSlots ?? null;
    step(here, readVerdict(typeof heatFile === 'function' ? heatFile() : heatFile), machineSlots().local);
    step(there, far ? farVerdict(farMeter, db.now()) : null, machineSlots().remote);
    const m = machineSlots(), total = layoutOf(lanes, slots, pools).total;
    const machines = [...(here.hot ? [THIS_MACHINE] : []), ...(there.hot ? [farMeter?.name ?? OTHER_MACHINE] : [])];
    db.setHeat(machines.length ? { total: Math.max(0, total - (m["local"] - m.localCap) - (m.remote - m.remoteCap)), reason: 'hot', machines,
      slots: { local: { settings: m["local"], total: m.localCap }, ...(far && { remote: { settings: m.remote, total: m.remoteCap } }) } } : null);
  }
  // The total the plans fill: the Settings total less what heat cut from each machine. A run on a burst cell is on Railway: it counts
  // against no total, capped or not, so every plan gets those tickets as `off` (src/router.mjs planState). The start plan and the
  // withdraw plan then count the same slots.
  const cooled = L => ({ ...L, side: sideJobs, ...(adapters.agent?.burst && { off: onCells(db) }) });
  // Each machine is counted against its own cap: a run over the cap of its machine (heat cut the slots under it) is `spare` and uses no
// slot of the other machine's share of the total, so one hot machine never stops the other (live, 2026-12-23).
  const heated = L => {
    const m = machineSlots(), cut = m["local"] - m.localCap + m.remote - m.remoteCap;
    if (!(cut > 0)) return cooled(L);
    const c = cells(db), spare = Math.max(0, c["local"].length - m.localCap) + Math.max(0, c.remote.length - m.remoteCap);
    return { ...cooled(L), total: Math.max(0, L.total - cut), spare };
  };
  const caps = () => { const m = machineSlots(); return { local: m.localCap, remote: m.remoteCap }; };

  function roomOnDisk() {
    let free;
    try { free = disk(); } catch (e) { return `the disk could not be read: ${e.message ?? e}`; }
    return free < minFreeGb * 2 ** 30 ? `low disk: ${(free / 2 ** 30).toFixed(1)} GB free` : null;
  }

  // With remote slots on, a run that goes on here back into work takes a local cell only while one is free (src/place.mjs roomHere);
  // otherwise it keeps its state and goes on before any new pick, since resumes come first in a tick. `step` is the step it goes on
  // at: a run that only re-checks a wait holds no cell. The wait is logged once, and each resume says where it went.
  // An urgent ticket that runs only here goes before a run that goes on and is not urgent (src/router.mjs hereFirst): `first` is read
  // once at the start of each tick, and the run it keeps out leaves the local slots it needs. An equal run goes on first.
  let hereAhead = { urgent: new Set(), count: 0 };
  const cellsOf = (r = null) => ({ remote: adapters.agent?.remoteSlots ?? null, total: layoutOf(lanes, slots, pools).total, localCap: caps().local, remoteCap: caps().remote, held: farWas, reserved: r && !hereAhead.urgent.has(r.ticket) ? hereAhead.count : 0 });
  const hereOk = r => mayRun(db, db.ticket(r.ticket), adapters.agent?.remoteSlots ?? null, 'here'); // this machine has what the ticket needs (src/needs.mjs)
  const noCell = new Set();
  function localCell(r, step) {
    const at = cellsOf(r);
    if (!at.remote || !resumesIntoWork(db, r, step) || roomHere(db, r, at)) { noCell.delete(r.id); if (db.alarmed(`nolocal:${r.id}`).count) db.clearAlarm(`nolocal:${r.id}`); return true; }
    // This machine lacks what the ticket needs: it waits for no local slot, and its card says what it waits for (src/place.mjs needWhy).
    if (!hereOk(r)) { if (!noCell.has(r.id)) { noCell.add(r.id); log(`${r.id} waits for a machine that has what it needs`); } return false; }
    const limit = Math.min(at.localCap, Math.max(0, at.total - at.remote.slots)), used = cells(db).local.length;
    if (!noCell.has(r.id)) { noCell.add(r.id); log(`${r.id} waits for a free local cell: ${used} of ${limit} in use`); }
    // The board says why it waits: a ticket marked for this Mac waits for a local slot, and with none set, that there are none.
    const marked = db.kv(`${HERE}${r.ticket}`) !== null || db.kv(`${BOUND}${r.id}`) !== null;
    // Only a wait that cannot end is an alarm: with no local slot set (limit 0) nothing frees one. A wait behind busy slots is a queue
    // that ends when a run finishes, so it is logged above and shown on the board, never raised (it raised and cleared 11 times a day).
    if (limit === 0) {
      const text = `${r.ticket} waits for a local slot${marked ? ': it must run on this Mac' : ''}, and no local slot is set (0 of 0).`;
      if (db.alarms().find(a => a.key === `nolocal:${r.id}`)?.text !== text) db.alarm({ key: `nolocal:${r.id}`, ticket: r.ticket, text });
    }
    return false;
  }
  // The move of a run that goes on. One that goes back into work asks goOn (src/place.mjs): it takes its cell with the move, so the
  // next run of the same pass reads it as counted.
  const goes = (r, step, move) => (resumesIntoWork(db, r, step) ? goOn(db, r, cellsOf(r), move) : move());
  // A run that goes back into work on a Railway cell that is gone or held by another run (adapters/agent/cells.mjs cellGone) is placed
  // again: 'remote', 'burst', 'local', or null while no place is free, and it waits. It leaves the cell only once it has a new place.
  // Any other run keeps its place: 'kept'. Seen live, 2026-12-22: two running builds placed on one removed cell, one cell with two.
  function placedAgain(r, step, full = false) {
    if (!resumesIntoWork(db, r, step) || !cellGone(db, r.id)) return 'kept';
    const was = db.kv(`${PLACE}${r.id}`);
    const where = placeRun(db, db.ticket(r.ticket) ?? { id: r.ticket }, { remote: adapters.agent?.remoteSlots ?? null, total: layoutOf(lanes, slots, pools).total, longestMs: longestOf(r), held: farWas, caps: caps(), full });
    if (where) { leaveFar(db, r.id); log(`${r.id} leaves ${was}: the cell is gone or held by another run, so it goes ${where}`); }
    return where;
  }
  // A run that stays on this machine (no place, or STAYS) and goes back into work with no local cell free is placed again by the rule a
  // new pick has (placeRun): the other machine, then a Railway cell. Its edits are committed and its branch is pushed first
  // (adapters/agent/cli.mjs handOff); a push that fails keeps the run here, and the board says why. A ticket that must run on this Mac
  // (what it needs is here alone) is given no other place by placeRun, so it stays and waits (localCell); so does a run bound here (BOUND).
  async function placedAway(r, step) {
    const far = adapters.agent?.remoteSlots ?? null, at = cellsOf();
    if (!far || !adapters.agent?.handOff || isAway(db, r.id) || (db.kv(`${BOUND}${r.id}`) !== null && hereOk(r)) || !resumesIntoWork(db, r, step) || roomHere(db, r, at)) return 'kept';
    const t = db.ticket(r.ticket) ?? { id: r.ticket };
    const where = placeRun(db, t, { remote: far, total: at.total, longestMs: longestOf(r), held: farWas, caps: caps() });
    if (where !== 'remote' && where !== 'burst') return 'kept';
    const key = `handoff:${r.id}`;
    try { await adapters.agent.handOff({ run: r.id, ticket: db0.ticket(r.ticket) ?? { id: r.ticket }, db: db0 }); }
    catch (e) {
      if (e?.stays) { if (db.alarmed(key).count) db.clearAlarm(key); log(`${r.id} stays: ${e.message}`); return 'kept'; }
      const why = String(e?.message ?? e);
      // A short fault (no network, a busy server) ends by itself: the run stays here and the next tick tries again. That is no fault to raise.
      if (isShortFault(e)) { if (db.alarmed(key).count) db.clearAlarm(key); log(`${r.id} stays: ${why.slice(0, 200)}`); return 'kept'; }
      // The worktree path is long and says nothing: without it the reason of the refusal fits in the text.
      const text = `${r.ticket} cannot move to another machine: its work could not be saved on its branch (${why.replace(/the worktree \S+ was kept: /, '').slice(0, 300)}), so it stays here and waits for a local slot.`;
      if (db.alarms().find(a => a.key === key)?.text !== text) { db.alarm({ key, ticket: r.ticket, text }); log(`${r.id} stays: ${text}`); }
      return 'kept';
    }
    if (db.alarmed(key).count) db.clearAlarm(key);
    leaveFar(db, r.id);
    log(`${r.id} has no local cell: its work is on its branch and it goes ${where}`);
    return where;
  }
  // A run placed on the other machine that goes back into work and finds no free slot there (mayGo: 'far') is placed again by the rule
  // a new pick has (placeRun): a free local cell, then a Railway cell. What the other machine pushed comes in first (adapters/agent/cli.mjs
  // handBack); work only there (a commit or an edit not pushed) keeps the run in its place, and the board says why. null: it stays.
  const handBackWaits = new Set();
  async function placedBack(r) {
    const far = adapters.agent?.remoteSlots ?? null, at = cellsOf();
    if (!far || !adapters.agent?.handBack || db.kv(`${PLACE}${r.id}`) !== 'remote') return null;
    const t = db.ticket(r.ticket) ?? { id: r.ticket };
    const where = placeRun(db, t, { remote: far, total: at.total, longestMs: longestOf(r), held: farWas, caps: caps() });
    if (where !== 'local' && where !== 'burst') { if (farWas) db.kv(`${FAR_HELD}${r.id}`, farWas); return null; }
    const key = `handback:${r.id}`;
    try { await adapters.agent.handBack({ db: db0, run: r.id, ticket: db0.ticket(r.ticket) ?? { id: r.ticket } }); }
    catch (e) {
      // A lost network (a host that does not resolve, a timeout) ends by itself: the run stays and the next pass tries again, so it is
      // logged once and raised never (it raised on every offline spell, 3 tickets at once).
      if (isShortFault(e)) { if (db.alarmed(key).count) db.clearAlarm(key); if (!handBackWaits.has(r.id)) { handBackWaits.add(r.id); log(`${r.id} stays on the other machine: the network is down, so it tries again`); } return null; }
      // Work only on the other machine is a wait that ends when that machine has a free slot: the run goes on there. It is logged once
      // and raised never (it stood as an alarm for an hour while the other machine was full).
      if (e?.stays) { if (db.alarmed(key).count) db.clearAlarm(key); if (!handBackWaits.has(r.id)) { handBackWaits.add(r.id); log(`${r.id} stays on the other machine: ${String(e.message).slice(0, 200)}`); } return null; }
      const text = `${r.ticket} waits for a free slot on the other machine: its work is only there (${String(e?.message ?? e).slice(0, 200)}), so it cannot go on ${where === 'local' ? 'here' : 'on Railway'} yet.`;
      if (db.alarms().find(a => a.key === key)?.text !== text) { db.alarm({ key, ticket: r.ticket, text }); log(`${r.id} stays on the other machine: ${text}`); }
      return null;
    }
    handBackWaits.delete(r.id);
    if (db.alarmed(key).count) db.clearAlarm(key);
    leaveFar(db, r.id);
    log(`${r.id} finds no free slot on the other machine: its work is on its branch and it goes ${where}`);
    return where;
  }
  function saidResume(r, from) {
    const at = cellsOf();
    if (!at.remote) return;
    const c = cells(db);
    log(`${r.id} resumes from ${from} ${c.remote.some(x => x.id === r.id) ? 'remote' : c.burst.some(x => x.id === r.id) ? 'burst' : 'local'}: ${c["local"].length} of ${Math.max(0, at.total - at.remote.slots)} local cells, ${c.remote.length} of ${at.remote.slots} remote`);
  }

  // May this ticket's work move now (router.mayMove)? One question for the resume of a waiting run and the stop of a running one.
  // A closed ticket still finishes a waiting run, and a running one that has a pull request. Behind a stop sign only a run whose
  // pull request waits to merge (its merge was asked for) goes on; any other run stops and keeps its commits.
  const merging = r => db.pr(r.id) !== null && db.runSteps(r.id).some(x => x.output === 'armed' || x.output === MERGE_LATER);
  const mover = () => {
    const L = layoutOf(lanes, slots, pools), B = board(db, L);
    // A done report's run works on a closed outcome: it always goes on.
    return r => { const t = db.ticket(r.ticket); return !!t && (r.job === REPORT_JOB || r.job === PROOF_JOB || mayMove(t, B, L, { merging: merging(r) }) || (t.stage === 'done' && (r.state === 'waiting' || db.pr(r.id) !== null))); };
  };
  // Behind a stop sign nothing is read or asked: a note there stays unread until the sign is off.
  // Read from the tick's board view (db.board), one per board change; its stop-sign memo is shared until the board changes.
  const behindSign = id => {
    const v = db.board(), t = id && v.byId.get(id);
    return !!t && !!signOf(t, x => v.byId.get(x), x => v.kids.get(x) ?? [], (v.signs ??= new Map()));
  };

  // Running work matches the owner's order at once: a build a fresh plan does not pick (its outcome must now wait on a
  // blocker, or work placed higher takes its slot) is withdrawn. Its worktree keeps its commits, its ticket is ready again,
  // and its next run carries on from that branch. The tracker stopping the ticket stops it for good. Kept: a run with a pull
  // request (it merges), an outcome's own run while only its open children hold it, a run whose agent work is over (agentDone), and
  // a watcher's look: its apply step judges the line at wait, the watch then holds the ticket, and a withdraw there left the look's
  // findings unasked (live, 2026-12-13: 20 of 21). A waiting run holds no slot.
  // A stop the owner reads on the ticket: why the engine stopped this run and when (the entry's time), written by db.cutRun with the move. It
  // is no failure and counts nothing: the ticket is ready again, and its API data carries the stop as `stopped` until its next run starts (db.stops).
  // One alarm for a ticket withdrawn withdrawnAlarm times: raised once, never again for the same ticket while it stands.
  function noteWithdrawn(ticket) {
    const n = churned(db.runsOf(ticket)).length, key = `withdrawn:${ticket}`;
    if (n < withdrawnAlarm || db.alarmed(key).count > 0) return;
    db.alarm({ key, ticket, text: `${ticket} was withdrawn ${n} times: the engine stops and starts it again and again, and each start spends agent time. Check why it is stopped (heat, a changed order or a hold).` });
  }
  async function withdraw() {
    // A ready ticket that runs only here and has no free local cell takes no slot of this plan, as in the start plan (src/router.mjs
    // planState, L.seat): it stops no build that was started past it. The order is the plan at the Settings slots: heat stops a run
    // only on its own machine, below.
    const far = adapters.agent?.remoteSlots ?? null;
    const seat = seats(db, { remote: far, total: layoutOf(lanes, slots, pools).total, held: farWas, caps: caps(), longestOf: t => longestAgentMs(runbookOf(t.job), adapters.agent?.limitMs) });
    const fresh = idealPlan(db, { ...cooled(inMode('live')), seat }), order = fresh.picks.map(p => p.ticket.id), keep = new Set(order);
    await gap('withdraw-plan'); // the plan above is one read of the board; the parts below each read it again
    const checking = checkingRuns(db);
    const moves = mover();
    // A run that no plan stops: one with a pull request that finishes, an outcome's side work, or one whose agent work is over.
    const stays = (r, t) => checking.has(r.id) || (t.stage === 'done' && db.pr(r.id) !== null)
      || (moves(r) && (db.pr(r.id) !== null || r.job === FILING_JOB || r.job === REPORT_JOB || r.job === WATCH_JOB || r.job === PROOF_JOB || (db.children(t.id).length > 0 && readyHold(db, t)?.code === 'kids') || agentDone(db, r)));
    // A change of order stops a run only for an Urgent ticket that the start plan cannot seat (no free cell of any kind it may take)
    // and that may take this run's cell: a local cell goes to any ticket, a cell of the other machine to one that may run there. Each
    // such ticket stops one run, the lowest ranked first. Any other run the order drops finishes, and the new order applies to the
    // next free cell (live, 2026-12-24: one job stopped three times in two minutes with 2 of 3 local cells in use and Railway free).
    // A lane that is no longer live (off, or no slot) stops its builds at once: that is a setting, not a change of order.
    const live = inMode('live'), liveBoard = board(db, live), offLane = t => { const id = liveBoard.route(t), l = [...live.lanes, ...live.pools].find(x => x.id === id); return !l || !(l.slots > 0); };
    const needs = [];
    {
      const running0 = new Set(db.runsIn('running', 'interrupted').map(r => r.ticket));
      const longest = t => longestAgentMs(runbookOf(t.job), adapters.agent?.limitMs), total = layoutOf(lanes, slots, pools).total;
      await gap('withdraw-starts');
      const starts = new Set(schedule(db, { ...heated(layoutOf(lanes, slots, pools)), seat: seats(db, { remote: far, total, held: farWas, caps: caps(), longestOf: longest }), extra: burstExtra() }).map(p => p.ticket.id));
      const mayFar = seats(db, { remote: far, total, held: farWas, caps: caps(), longestOf: longest }).far;
      for (const p of fresh.picks) if (!p.side && fresh.urgent.has(p.ticket.id) && !running0.has(p.ticket.id) && !starts.has(p.ticket.id)) needs.push({ far: mayFar(p.ticket) });
    }
    needs.splice(0, db.runsIn('cancelling').length); // a run already stopping frees its cell for one of them
    const rankOfRun = r => { const p = db.ticket(r.ticket)?.priority ?? 0; return p === 0 ? 5 : p; };
    const orderStops = new Set();
    if (needs.length) {
      const remoteIds = new Set(cells(db).remote.map(x => x.id)), localIds = new Set(cells(db).local.map(x => x.id));
      const low = db.runsIn('running', 'interrupted').filter(r => { const t = db.ticket(r.ticket); return t && !keep.has(t.id) && !stays(r, t) && (localIds.has(r.id) || remoteIds.has(r.id)); })
        .sort((a, b) => rankOfRun(b) - rankOfRun(a) || b.started - a.started || (a.id < b.id ? 1 : -1));
      for (const n of needs) {
        const i = low.findIndex(r => localIds.has(r.id) || n.far);
        if (i >= 0) orderStops.add(low.splice(i, 1)[0].id);
      }
    }
    for (const r of db.runsIn('running', 'interrupted')) {
      const t = db.ticket(r.ticket);
      if (!t || keep.has(t.id) || stays(r, t)) continue;
      const byTracker = t.intent === 'cancelled' || t.intent === 'closed';
      const hold = byTracker ? null : holdReason(db, { ...t, stage: 'ready' });
      if (!byTracker && !hold && !orderStops.has(r.id) && !offLane(t)) continue;
      const by = byTracker ? null : hold?.code === 'signed' ? 'sign' : hold?.code === 'blocked' ? (hold.outcome ? 'outcome' : 'blocker') : hold ? hold.code : 'order';
      // The reason and its cause are fields of the run, written with the move, so a crash cannot leave one without the other.
      // The cut's entry (db.cutRun) names what held it. For an order stop: the runs that hold the slots it could use, and how many there are: it
      // starts again only when one of them ends, the count rises or a person's order moves it into the running set (src/restart-gate.mjs).
      let stop;
      if (!byTracker) {
        if (by === 'sign') stop = { reason: 'sign', on: [hold.sign] };
        else if (hold?.code === 'blocked') stop = { reason: by, on: hold.open, outcome: hold.outcome };
        else if (hold) stop = { reason: 'hold', on: [hold.code, ...(hold.open ?? [])] };
        else {
          const lay = layoutOf(lanes, slots, pools), lane = [...lay.lanes, ...lay.pools].find(x => x.id === r.lane);
          stop = { reason: 'order', on: db.openRuns().filter(x => x.id !== r.id && x.lane === r.lane && !SIDE_JOBS.has(x.job)).map(x => x.id), slots: lane?.slots ?? 0, rank: t.rank ?? 0, priority: t.priority ?? 0 };
        }
      }
      const said = byTracker ? trackerCause(db, r, t.intent) : null;
      if (!db.moveRun(r.id, ['running', 'interrupted'], 'cancelling', byTracker ? { by: said } : { reason: 'withdrawn', by, stop })) continue;
      movedNote(r, said);
      noteWithdrawn(t.id);
      log(`${t.id} withdrawn: ${byTracker ? 'the tracker stopped it' : by === 'sign' ? 'a stop sign holds it; its commits are kept' : hold?.code === 'blocked' ? hold.text : hold ? `held (${by})` : 'the order changed: it waits for its turn'}`);
    }
    // Heat: a hot machine stops the runs on it over its cap only after it was hot without a break for heatStopMs; each stop starts that
    // count again, so one run stops for each heatStopMs of heat. The run that started last stops first among runs of the same priority,
    // a ticket heat stopped in the last 30 minutes after the others, an urgent ticket after all of them. A run on the other machine is
    // never stopped for heat here, nor one here for heat there, nor one on a Railway cell.
    const at = cells(db), m = machineSlots(), now = db.now();
    const heatStops = id => db.entries(id, 'stopped').filter(e => e.body.reason === 'heat');
    const stopsIn = (id, ms) => heatStops(id).filter(e => e.at >= now - ms).length;
    for (const a of db.alarms()) if (a.key.startsWith('heat:') && a.ticket && stopsIn(a.ticket, HEAT_ALARM_MS) < HEAT_ALARM_STOPS) db.clearAlarm(a.key); // the stops aged out: the alarm recovers, and a new burst raises it again
    const priorityOf = r => { const p = db.ticket(r.ticket)?.priority ?? 0; return p === 0 ? 5 : p; };
    const sustained = h => h.since != null && h.last - h.since >= heatStopMs;
    for (const [h, runs, cap, name] of [[here, at.local, m.localCap, THIS_MACHINE], [there, far ? at.remote : [], m.remoteCap, farMeter?.name ?? OTHER_MACHINE]]) {
      let over = runs.length - cap;
      if (h.cap == null || over <= 0 || !sustained(h)) continue;
      const first = runs.filter(r => r.state === 'running' && !stays(r, db.ticket(r.ticket) ?? {})).map(r => ({ r, urgent: priorityOf(r) === 1, recent: stopsIn(r.ticket, HEAT_ALARM_MS), p: priorityOf(r) }))
        .sort((a, b) => a.urgent - b.urgent || a.recent - b.recent || b.p - a.p || b.r.started - a.r.started || (a.r.id < b.r.id ? 1 : -1));
      for (const { r } of first) {
        if (over <= 0 || !sustained(h)) break;
        if (!db.moveRun(r.id, ['running'], 'cancelling', { reason: 'withdrawn', by: 'heat', stop: { reason: 'heat', on: [name], cap: db.heat()?.total ?? 0 } })) continue;
        over--;
        h.since = h.last;
        noteWithdrawn(r.ticket);
        log(`${r.ticket} withdrawn: ${name} is hot; its commits are kept`);
        const times = heatStops(r.ticket).filter(e => e.at >= now - HEAT_ALARM_MS).map(e => new Date(e.at).toISOString());
        if (times.length >= HEAT_ALARM_STOPS && !db.alarmed(`heat:${r.ticket}`).count) db.alarm({ key: `heat:${r.ticket}`, ticket: r.ticket, text: `heat stopped ${r.ticket} ${times.length} times in an hour: ${times.join(', ')}` });
      }
    }
  }
  // Paused: every running session ends (its ticket is ready again once the pause lifts: a withdrawn run is no stop), and
  // every armed merge is disarmed so nothing lands, whatever state its run is in. The arm step then reads MERGE_LATER,
  // so the merged wait arms it again when the run resumes.
  async function hold() {
    for (const r of db.runsIn('running', 'interrupted')) {
      if (!db.moveRun(r.id, ['running', 'interrupted'], 'cancelling', { reason: 'withdrawn', by: 'pause' })) continue;
      log(`${r.ticket} withdrawn: paused`);
    }
    await disarmArmed([...OPEN_RUN, 'cancelled'], 'paused');
  }

  // Disarm the pull request of each run that has one, in the given run states. The pull request number is the fact (the arm step's
  // output is not: a redo erases it, a killed arm step stores nothing); disarmMerge is safe on one that is not armed. A run of an ended
  // state is disarmed once (recorded in meta, as its steps cannot be written); a live run once per pause.
  const disarmedHold = new Set();
  async function disarmArmed(states, why) {
    for (const { id: run, state } of db.armedRuns(...states)) {
      const live = OPEN_RUN.includes(state);
      const holdKey = `${run}:${state}`;
      if (disarmedHold.has(holdKey)) continue;
      if (db.alarmed(`disarmwait:${run}`).until > db.now()) continue;
      const ticket = db.ticket(db.run(run).ticket);
      const steps = db.runSteps(run);
      const n = db.pr(run);
      if (n === null) continue;
      const armId = (steps.find(x => x.output === 'armed' || x.output === MERGE_LATER) ?? steps.find(x => /(^|\/)arm$/.test(x.id)))?.id ?? 'arm';
      const done = () => {
        db.clearAlarm(`disarmwait:${run}`); db.clearAlarm(`disarmfail:${run}`);
        if (live) { disarmedHold.add(holdKey); for (const x of steps) if (x.output === 'armed') db.setStep(run, x.id, 'done', MERGE_LATER); }
        else db.meta(`disarmed:${run}`, 1);
      };
      try {
        await bound(Promise.resolve((adapters.githubFor?.(ticket, run) ?? adapters.github)?.disarmMerge?.(n)));
        done();
        log(`${ticket.id} merge disarmed: ${why}`);
      } catch (e) {
        log(`${ticket.id} merge not disarmed: ${e.message ?? e}`);
        // A short fault (rate limit, server, network) is tried again after its retry time or a growing back-off, with no
        // cap: giving up would leave the pull request armed. A fault that keeps failing for good (a repository no longer
        // mapped) is tried a few times, then given up with one alarm, so the scan does not call the tracker on every tick.
        if (kindOf(e) === 'transient') {
          const wait = e?.retryAt ?? db.now() + backoff(db.alarmed(`disarmwait:${run}`).count + 1, pol('stepBackoff'), pol('stepBackoffMax'));
          db.alarm({ key: `disarmwait:${run}`, until: wait });
          continue;
        }
        const tries = db.alarm({ key: `disarmfail:${run}` });
        if (tries >= 5) {
          db.alarm({ key: `disarm:${run}:${armId}`, ticket: ticket.id, text: `gave up disarming the merge of ${run} after ${tries} tries: ${e.message ?? e}` });
          done();
        }
      }
    }
  }

  // A person's move to Canceled in the tracker that ends a live run says so, once for the run; a move with no live run says nothing.
  function movedNote(run, cause) {
    if (cause !== 'person' || !adapters.tracker?.comment) return;
    const step = db.runSteps(run.id).at(-1)?.id ?? 'none';
    Promise.resolve(adapters.tracker.comment(run.ticket, `Stopped: this ticket was moved to Canceled in the tracker. The run ended at step ${step}. Its branch is kept.`, `moved-canceled:${run.id}`))
      .catch(e => log(`${run.ticket} stop note not posted: ${e.message ?? e}`));
  }

  function endCancels() {
    for (const r of db.runsIn('cancelling')) {
      const h = live.get(r.id);
      // The job gets SIGTERM at the first sight of the cancel and stops its step records cleanly (its own poll
      // also kills its agents); one that has not stopped after the cancel-kill wait is killed.
      if (h?.child) {
        if (!h.cancelAt) { h.cancelAt = Date.now(); signal(h.child, 'SIGTERM', false); }
        else if (Date.now() - h.cancelAt > pol('cancelKill')) signal(h.child, 'SIGKILL', true);
      }
      else if (!h && (r.claim_until ?? 0) < db.now()) settleCancel(r);
    }
  }

  // One event that throws must not stop the tick, or it is retried first on every tick and nothing else ever runs: it is
  // tried again after a back-off, and after eventTries it is recorded as a finding and marked handled.
  const failed = (ev, e) => {
    log(`event ${ev.key} failed: ${e.message ?? e}`);
    try {
      if (!db.failEvent(ev.key, pol('eventTries'), pol('eventRetry'))) return;
      const p = ev.payload ?? {};
      // Always an alarm: an event with no stored ticket (a UI upsert, a tracker upsert not yet stored) would leave no trace.
      db.alarm({ key: `event:${ev.key}`, ticket: ev.ticket && db.ticket(ev.ticket) ? ev.ticket : null, text: `event ${ev.type} failed ${pol('eventTries')} times and was dropped: ${e.message ?? e}` });
      if (ev.ticket && db.ticket(ev.ticket))
        db.addEntry(ev.type === 'note'
          ? { ticket: ev.ticket, kind: 'note', body: { text: p.text, read: null }, key: `n:${ev.ticket}:${ev.key}` }
          : { ticket: ev.ticket, kind: 'finding', body: { error: `event ${ev.type} failed: ${e.message ?? e}` }, key: `ev:${ev.key}` });
    } catch (e2) { log(`event ${ev.key} not recorded: ${e2.message ?? e2}`); }
  };
  // What a paused tick applies: the owner's commands (a command the tracker sent waits), and the tracker's ticket data (title, body, parent, blockers, labels, state), so
  // the engine shows the tracker's truth while it starts no work. A note stays unread (reading one may resume a run) until unpause.
  const COMMANDS = new Set(['cancel', 'restart', 'answer', 'goal', 'report']), DATA = 'ticket.upsert';
  const pausedReads = ev => ev.type === DATA || (COMMANDS.has(ev.type) && ev.source !== adapters.tracker?.name);
  let eventsReadAt = -Infinity; // the time the last tick read its pending events at (nextDue)
  function readEvents(only = null) {
    for (const ev of db.pendingEvents(eventsReadAt = db.now())) {
      if (chores.has(ev.key) || (only && !only(ev)) || (ev.type === 'note' && behindSign(ev.ticket))) continue;
      let reading;
      try { reading = handle(ev); } catch (e) { failed(ev, e); continue; }
      if (!reading) { db.markHandled(ev.key); continue; }
      // Reading a note calls an agent: it runs beside the tick and is handled once read; the controller then wakes, as an answer
      // may resume a run. An engine that stops first reads it again on its next start.
      chores.set(ev.key, reading.then(() => db.markHandled(ev.key), e => failed(ev, e)).finally(() => { chores.delete(ev.key); db.wake(); }));
    }
    // A question whose need is over (a ticket he moved to Done, Canceled or Backlog, a step passed, a blocker gone) closes, whether it was asked before or after his move was read.
    settleUnneeded(db);
  }

  // The context of a read of one repository's main (src/main-red.mjs): the event of a finished run, a look at start, a look while a merge waits.
  const mainCtx = (hub, more = {}) => ({ db, hub, now: () => db.now(), tracker: adapters.tracker, repoKey: Object.keys(rules.repoInfo ?? {}).find(k => String(rules.repoInfo[k].github).toLowerCase() === String(hub.slug).toLowerCase()), into: rules.filing?.alarms, prefix: adapters.agent?.branchPrefix, ...more });
  // A look at a repository's main the events never told about: once for each repository at start.
  const looked = new Set();
  const look = async (hub, first = false) => { try { return await lookMain(mainCtx(hub, { first })); } catch (e) { log(`main of ${hub?.slug}: ${e.message ?? e}`); return null; } };

  // Between the parts of a pass the engine lets the requests that wait run (setImmediate reaches the poll phase of the loop). No write
  // lock is held here: each part writes in its own transaction and reads the board again after the gap, so a save that lands in a gap is
  // seen by the parts not yet run or by the next pass, never by half a part. `between` is true (the engine, bin/of.mjs), a function that is given
  // the name of the gap (the tests save in each one), or unset (none: a test that reads the board right after a tick sees no job go on).
  const gap = async name => { if (typeof between === 'function') await between(name); else if (between === true) await new Promise(ok => setImmediate(ok)); };
  async function tick() {
    passes++;
    mayAnswers.clear();
    if (!paused) disarmedHold.clear();
    sharedWatcher();
    // A full check also writes each met line's event again if it is not there (src/proof-schedule.mjs).
    if (fullCheck.begin(db.now(), reconfigured || (wasPaused && !paused))) forgetMet(db);
    reconfigured = false;
    if (paused) { wasPaused = true; readEvents(pausedReads); await hold(); endCancels(); await sweep(); return 0; }
    if (wasPaused) { wasPaused = false; resumed = db.now(); }
    for (const h of adapters.githubs ?? []) if (h?.slug && !looked.has(h.slug)) { looked.add(h.slug); await slow(`look ${h.slug}`, () => look(h, true)); }
    // Once an hour: the writes GitHub shows against the turns the limiter gave (src/write-audit.mjs). It reads every repository, so the
    // tick never waits for it: awaited here it held every start and resume for 2 minutes in each hour (live, 2026-12-25).
    slow('write-audit', () => auditWrites({ db: db0, hubs: adapters.githubs ?? [adapters.github], prefix: adapters.agent?.branchPrefix })).catch(e => log(`write audit: ${e.message ?? e}`));
    await gap('events');
    db.board(); // the tick's view of the board: its ticket, children and stop-sign lookups read it until a write changes the board
    readEvents();
    await gap('adopted');
    holdAdopted();
    await slow('meter', readFar); // the other machine's meter: its hot or cool verdict (checkHeat) and its load guard (farHeld)
    await gap('heat');
    checkHeat(); // before the withdraw plan: a hot reading stops the runs over the cap on this same tick
    await gap('withdraw');
    await withdraw();
    // A run left waiting on a ticket the tracker stopped is cancelled: no job holds it, so it ends now. A closed ticket is not:
    // the engine's own pull request closes it on merge, and the run must still read the merge and finish its last steps. A report
    // run is not: it writes the stopped outcome's short report, and waits only to write it again.
    await gap('cancels');
    for (const r of db.runsIn('waiting')) {
      const t = db.ticket(r.ticket);
      if (t?.intent !== 'cancelled' || r.job === REPORT_JOB) continue;
      const said = trackerCause(db, r, t.intent);
      if (!db.moveRun(r.id, ['waiting'], 'cancelled', { by: said })) continue;
      movedNote(r, said);
      log(`${r.ticket} waiting run ${r.id} cancelled: the tracker stopped the ticket`);
    }
    endCancels();
    await disarmArmed(['cancelled'], 'cancelled');
    await gap('repost');
    await slow('repost', () => bound(repost(db, adapters, { ...rules, skip: behindSign }))).catch(e => log(`questions not reposted: ${e.message ?? e}`));
    try { keyLines(db, { parentJob: adapters.tracker?.parentJob }); await slow('keys', () => bound(sendKeys(db, adapters.tracker))); } catch (e) { log(`line keys not written: ${e.message ?? e}`); }
    if (moved) {
      moved = false;
      try {
        const r = await bound(fixCrossings(db, adapters.tracker, rules.filing?.alarms?.under ?? adapters.home ?? null, adapters.tracker?.parentJob));
        if (r.converted || r.moved || r.skipped) log(`a move made links cross two outcomes: ${r.converted} turned into outcome links, ${r.moved} nits moved, ${r.skipped} kept`);
        for (const f of r.failed) log(`${f.waiter} waits on ${f.blocker} not linked: ${f.error}`);
      } catch (e) { log(`crossing links not converted: ${e.message ?? e}`); }
    }
    if (stopping) return 0;
    if (db.now() < pausedUntil()) return 0;
    // A watcher whose look is missed, also while the engine was down (the first tick is at start), asks the owner once per gap.
    // A watcher in a work stream that is off asks nothing: its look falls due when the stream comes back on.
    // A ring of outcomes already on the board at start (one made before links were checked) is one question that names the link to remove.
    await gap('looks');
    if (!ringsRead) { ringsRead = true; try { askRing(); } catch (e) { log(`outcome rings not checked: ${e.message ?? e}`); } }
    // A look that waits only for a slot is not late: the run found no free slot (its mark), so there is nothing to ask the owner. The
    // question comes only when a slot was free and the look still did not start (live, 2026-12-24).
    const waitsOnlyForSlot = id => db.kv(`${PICK_WAIT}${id}`) !== null || db.runsIn('waiting').some(r => r.ticket === id && db.kv(`${SLOT_WAIT}${r.id}`) !== null);
    try { await slow('missed-looks', () => bound(missedLooks(db, adapters, rules, { ...DEFAULT_POLICY, ...policy }, resumed, pausedLanes(), t => ['kids', 'blocked', 'signed', 'intent'].includes(readyHold(db, t)?.code) || waitsOnlyForSlot(t.id)))); } catch (e) { log(`missed looks not checked: ${e.message ?? e}`); }
    try { await slow('deadlines', () => bound(sendDeadlines(db, adapters.tracker, { ...DEFAULT_POLICY, ...policy }))); } catch (e) { log(`look deadlines not sent: ${e.message ?? e}`); }
    await gap('proofs');
    // Each proof line of a watched outcome is marked again: a lock that opened or a due date that passed shows with no check (src/proof-watch.mjs).
    try { await slow('proof-looks', () => bound(proofLooks(db, adapters))); } catch (e) { log(`proof lines not checked: ${e.message ?? e}`); }
    // The proof scheduler lists each open outcome whose unlocked proofs fell due, one pending check each (src/proof-schedule.mjs).
    // The owner's answers to a loosened proof (src/proof-why.mjs) are saved before the scheduler reads the proofs.
    try { settleLoosens(db, { machines: withEngine(rules.filing?.machines) }); } catch (e) { log(`loosened proofs not saved: ${e.message ?? e}`); }
    try { for (const d of scheduleProofs(db, db.now(), { paused: pausedLanes() })) log(`${d.outcome} proof check due: line${d.lines.length > 1 ? 's' : ''} ${d.lines.join(', ')}`); } catch (e) { log(`proofs not scheduled: ${e.message ?? e}`); }
    // Once, the open outcomes not fully filed when the engine stopped writing first tickets are named in one question (src/unstick.mjs).
    try { await slow('unfiled', () => bound(unfiledPass(db, adapters, rules))); } catch (e) { log(`unfiled outcomes not named: ${e.message ?? e}`); }
    // The line links pass runs beside the tick, one outcome at a time, until every outcome of every work stream (open, or done in the
    // last 30 days) has its After rows and blockers linked once (src/line-links.mjs).
    if (!chores.has(LINKS_KEY) && adapters.agent?.complete && db.kv(LINKS_KEY) === null) {
      chores.set(LINKS_KEY, lineLinksStep(db0, adapters, { parentJob: adapters.tracker?.parentJob })
        .then(o => o && db.wake(), e => log(`line links not made: ${e.message ?? e}`)).finally(() => chores.delete(LINKS_KEY)));
    }
    db.setCapacityUntil(null);
    await gap('resumes');
    const wall = db.now(), m = mono();
    if (lastWall != null && (wall - lastWall) - (m - lastMono) > clockJump) {
      graceUntil = wall + ttl;
      log(`clock jump or sleep of ${Math.round(((wall - lastWall) - (m - lastMono)) / 1000)} s seen: claims are not judged for ${Math.round(ttl / 1000)} s`);
    }
    lastWall = wall; lastMono = m;
    const grace = wall < graceUntil;
    let started = 0;
    // Read once for the whole tick, before any resume: the urgent tickets that run only here and would take a free local slot.
    try {
      const L = layoutOf(lanes, slots, pools), far0 = adapters.agent?.remoteSlots ?? null;
      const held0 = far0?.guard && farMeter ? remoteHold(farMeter, far0.guard, db.now()) : null;
      hereAhead = hereFirst(db, { ...heated(L), seat: seats(db, { remote: far0, total: L.total, held: held0, caps: caps(), longestOf: t => longestAgentMs(runbookOf(t.job), adapters.agent?.limitMs) }) }, { held: new Set() });
    } catch (e) { hereAhead = { urgent: new Set(), count: 0 }; log(`urgent local tickets not read: ${e.message ?? e}`); }
    // No resume while the disk is short: a job that died on a full disk would only die again.
    const resumeRoom = roomOnDisk();
    if (resumeRoom) log(`${resumeRoom}, no resumes`);
    // A run found as running with a lapsed claim (a hard stop) still counts as a local cell, so the slot check of a resume would see
    // every such run as holding one. Each is first saved and made interrupted, which frees its count; the pass below then lets back only
    // as many as the machine has slots, and the others wait in the line with their reason (live, 2026-12-25: 7 runs of 1 local slot).
    const cutLapsed = new Set();
    if (!resumeRoom && !grace) {
      for (const r of db.runsIn('running').filter(r => r.claim_until < db.now() && !live.has(r.id))) {
        if (db.runSteps(r.id).length) db.cutRun(r.id, 'engine-killed');
        await saveKept(r, 'engine-killed'); // before anything else touches its folder
        if (reapJob(r)) log(`${r.id} earlier job killed on takeover`);
        if (db.moveRun(r.id, ['running'], 'interrupted')) cutLapsed.add(r.id);
      }
    }
    // The run that was already on this machine goes first; a run placed on the other machine keeps its place and asks no local cell.
    const lapsedFirst = db.runsIn('interrupted', 'running').filter(r => r.state === 'interrupted' || r.claim_until < db.now()).sort((a, b) => Number(isAway(db, a.id)) - Number(isAway(db, b.id)));
    for (const r of lapsedFirst) {
      if (resumeRoom) break;
      if (grace && r.state === 'running') continue;
      if (live.has(r.id)) {
        // A job whose heartbeat stopped (a wedged loop, a stopped process) never exits and holds its slot: once its
        // claim has been lapsed for a whole ttl, its process group is killed and the exit handler resumes the run.
        const h = live.get(r.id);
        if (h.child && r.state === 'running' && r.claim_until < db.now() - ttl) { log(`${r.id} job wedged: killed`); signal(h.child, 'SIGKILL', true); }
        continue;
      }
      if (r.state === 'interrupted' && SIDE_JOBS.has(r.job) && !isAway(db, r.id) && sideRoom(db, { side: sideJobs }) <= 0) continue; // past the limit of side jobs: it goes on when one ends
      if (db.runSteps(r.id).length) db.cutRun(r.id, r.state === 'interrupted' ? 'engine-shutdown' : 'engine-killed'); // a job that died: the cut is written when the engine finds it
      if (!cutLapsed.has(r.id)) await saveKept(r, r.state === 'interrupted' ? 'engine-shutdown' : 'engine-killed'); // before anything else touches its folder
      const cut = r.state === 'interrupted' ? db.runSteps(r.id).filter(s => s.state === 'running').at(-1) ?? null : null;
      let again = r.state === 'interrupted' ? placedAgain(r, cut) : 'kept';
      if (again === 'kept' && r.state === 'interrupted') again = await placedAway(r, cut);
      if (!again || (again === 'kept' && r.state === 'interrupted' && !localCell(r, cut))) continue;
      const back = () => db.moveRun(r.id, ['interrupted'], 'running', { claimUntil: db.now() + ttl, owner });
      const took = r.state !== 'interrupted' ? db.claim(r.id, { owner, ttl }) : again === 'kept' ? goes(r, cut, back) : goOn(db, r, cellsOf(), back, again !== 'local');
      if (!took) continue;
      if (again === 'remote') db.kv(`${PLACE}${r.id}`, 'remote');
      if (again === 'burst') takeCell(db, r.id);
      // The job of an earlier engine process (after a handoff or a restart) may still be alive and writing in the
      // worktree: its group stops before the new job starts.
      if (r.state === 'running' && reapJob(r)) log(`${r.id} earlier job killed on takeover`);
      if (r.state === 'interrupted' && !cutLapsed.has(r.id)) { db.interruptSteps(r.id); saidResume(r, 'interrupted'); }
      launch(r.id); started++;
    }
    // A waiting run resumes only when what it waits for came: its retry time, an answer, or an event its wait names on its
    // ticket since it last checked; otherwise it is checked again after `recheck`.
    await gap('waits');
    const moves = mover();
    const waits = db.runsIn('waiting').map(r => db.waitingStep(r.id)?.output);
    // A lost Claude login is no outage that clears itself: it is said at once, in words a person can act on. The agent's typed
    // report (output.auth, from its api_error or a 401) counts as much as its words. An empty credit balance is the same kind.
    const lost = o => !!o?.auth || CLAUDE_AUTH_TEXT.test(String(o?.error ?? ''));
    const broke = o => !!o?.credit || CLAUDE_CREDIT_TEXT.test(String(o?.error ?? ''));
    const login = db.alarms().find(a => a.key === CLAUDE_LOGIN_KEY), credit = db.alarms().find(a => a.key === CLAUDE_CREDIT_KEY);
    if (waits.some(lost) && !login) db.alarm({ key: CLAUDE_LOGIN_KEY, text: CLAUDE_LOGIN_ALARM, cause: 'signed-out' });
    else if (!waits.some(lost) && login) db.clearAlarm(CLAUDE_LOGIN_KEY);
    if (waits.some(broke) && !credit) db.alarm({ key: CLAUDE_CREDIT_KEY, text: CLAUDE_CREDIT_ALARM, cause: 'no-credit' });
    else if (!waits.some(broke) && credit) db.clearAlarm(CLAUDE_CREDIT_KEY);
    // A fault of a GitHub token pool has its own alarm (engine:config:github-pool, src/github-kernel.mjs), which ends when a lent token works:
    // counted here too, the outage text changed with each count and raised again while nothing recovered.
    const poolFault = o => /GitHub token pool/.test(String(o?.error ?? ''));
    const stuck = waits.filter(o => o?.faults >= OUTAGE_HOLDS && !o.remote && !lost(o) && !broke(o) && !poolFault(o) && !prTurnCause(o?.error)); // a turn in the engine's pace or GitHub's shared wait is no fault (src/pr-limit.mjs); a remote job's fault is its ticket's alone
    const said = db.alarms().find(a => a.key === 'engine:outage');
    if (stuck.length) {
      const text = `${stuck.length} run${stuck.length === 1 ? ' is' : 's are'} held by a fault that keeps coming back: ${String(stuck[0].error).slice(0, 200)}`;
      // The run count and a retry time in the words change with every tick: only a different fault raises it again.
      const same = t => String(t ?? '').replace(/^\d+ runs? (is|are)/, '#').replace(/\d+/g, '#');
      if (!said || same(said.text) !== same(text)) db.alarm({ key: 'engine:outage', text, cause: 'held-by-fault' });
    } else if (said) db.clearAlarm('engine:outage');
    // A tracker rate limit holds only the steps that wait on the tracker: a ready build still starts, and its
    // tracker writes wait in the push. While a step waits on it, the tracker is asked once a minute with one small call; once it
    // answers, each such step goes on at once, before its retry time (ended). The board names the limit and the top caller.
    trackerUp = await trackerTick();
    githubTick();
    try { await fullCheck.run('unserved', ['tickets', 'lines', 'runs', 'entries', 'alarms'], () => unservedPass(db, { open: t => isOpenOutcome(db, t), asked: id => holdsWork(db, id) })); } catch (e) { log(`unserved goals: ${e.message ?? e}`); }
    await gap('budget');
    await slow('budget', budgetTick);
    await slow('moot', mootTick);
    await slow('old-waits', oldWaitTick); // on every pass: a wait let go frees its slot, so a run may start
    let outage = false; // a run held on a machine-wide fault counts as busy: no new run starts beside it (its words are the pause reason)
    let wanted = 0; // the runs and tickets that wait for a cell and may take a burst cell: the cells to start (adapters/agent/railway.mjs)
    // The other machine over its guard (remoteSlots.guard) takes no new run this tick; its running runs go on (src/place.mjs). A meter
    // that hangs or fails holds nothing.
    const far = adapters.agent?.remoteSlots ?? null;
    if (far && db.now() - runnerAt > 600_000) { runnerAt = db.now(); runnerVer = await runnerVersion(far.cmd); }
    // The sheets of the machines (src/sheets.mjs): asked at the start, when the remote settings change, when a cell turns healthy or a
    // remote call fails (ASK_NOW), and every 10 minutes. The ask runs beside the tick with a 30 second limit for each machine, so a slow
    // machine never delays a start.
    if (far) repoKeysAlarm(db, far, Object.keys(cfg.repoMap ?? {}));
    else db.clearAlarm?.('sheet:repos');
    if (far?.railwayOnly?.length && adapters.agent?.burst && limitOf(db, 'burst', adapters.agent.burst.cells) <= 0) { if (!db.alarmed('railway-only:no-cells').count) db.alarm({ key: 'railway-only:no-cells', text: `remoteSlots.railwayOnly names ${far.railwayOnly.join(', ')} but Railway has 0 slots: their tickets wait and nothing runs them.` }); }
    else db.clearAlarm?.('railway-only:no-cells');
    const sig = JSON.stringify(far ?? null);
    if (engineAt === 0 || db.now() - engineAt >= ASK_EVERY_MS) { engineAt = db.now(); putEngine(db0, { far, repoKeys: Object.keys(cfg.repoMap ?? {}), version: VERSION }); } // the engine Mac sends its own sheet every ask interval, whatever the other asks do
    if (!sheetBusy && adapters.agent?.sheetAsk && (sheetAt === 0 || sig !== sheetSig || db.kv(ASK_NOW) !== null || db.now() - sheetAt >= ASK_EVERY_MS)) {
      sheetSig = sig; sheetAt = db.now(); sheetBusy = true; db.kvDelete(ASK_NOW);
      const keys = Object.keys(cfg.repoMap ?? {});
      askSheets(db0, { far, repoKeys: keys, repoNames: repoNamesOf(cfg.repoMap), version: VERSION, runner: runnerVer, runnerRepos: () => adapters.agent.repoList().catch(() => null), cells: burstCells(db) }, host => adapters.agent.sheetAsk(host))
        .catch(e => log(`sheets not read: ${e.message ?? e}`)).finally(() => { sheetBusy = false; });
    }
    const farHeld = far?.guard && farMeter ? remoteHold(farMeter, far.guard, db.now()) : null; // read at the start of the tick (readFar)
    if (farHeld !== farWas) log(farHeld ? 'the other machine is over its guard: no new run goes there' : 'the other machine is under its guard again');
    farWas = farHeld;
    const faultRuns = []; // runs waiting out a short fault of their own: only a fault of the whole machine, or one seen on two tickets, holds new starts
    const heldRepos = new Set(); // a run held on a git fault in its own clone holds new starts in that repository only
    const dead = new Map(); // run id -> [ticket, why]: a run to go on that no plan will ever pick
    // A run whose Railway cell is still its own goes on before one placed again, which could take that idle cell (placedAgain).
    // An Urgent run goes first of all. A run that was ready and found no free cell is kept in `lacking`: the start
    // pass below leaves a slot that frees up after this walk to it, not to a new build (live, 2026-12-23: a new build took the slot).
    // at: where the run may really go. 'local': it can run nowhere else (seats().only), so it holds no slot of the other machine or of
    // Railway; 'any': it may take a cell of another kind. far: it may take a slot of the other machine now (seats().far).
    await gap('walk');
    const lacking = [];
    looksWait = false;
    const seatNow = seats(db, { remote: far, total: layoutOf(lanes, slots, pools).total, held: farHeld, caps: caps() });
    const lack = (r, who, ms) => { markSlotWait(db, r.id); lacking.push({ r, at: seatNow.only(who, ms) ? 'local' : 'any', far: seatNow.far(who, ms) }); };
    // Urgent here means what the plan counts (src/router.mjs hereFirst): the owner's mark, or a hold on an Urgent ticket. A ticket the plan
    // lifts leaves a cell to a run only when that run is lifted too; else each left the cell to the other and it stayed empty (live, 2026-12-24).
    const urgentTicket = id => db.ticket(id)?.priority === 1 || hereAhead.urgent.has(id);
    const urgentRun = r => (urgentTicket(r.ticket) ? 1 : 0);
    if (!restarted) spreadRestart();
    mergeLookTick();
    // Work that goes back into a slot comes first. The looks follow in line: the holder of the merge turn or a repair of a red main, then an
    // urgent ticket, then the wait that began first.
    const isLook = r => { const h = db.waitingStep(r.id); return !!h && !resumesIntoWork(db, r, h); };
    const lineRank = r => { const t = db.ticket(r.ticket); return turnHolder(db, t ?? { id: r.ticket }) === r.id || repairTicket(t) ? 0 : urgentByTree(db, t) ? 1 : 2; };
    const looksIn = new Map(db.runsIn('waiting').filter(isLook).map(r => [r.id, { rank: lineRank(r), at: db.waitingStep(r.id).at }]));
    const byWork = slotOrder(db);
    const walk = db.runsIn('waiting').sort((a, b) => (looksIn.has(a.id) - looksIn.has(b.id))
      || (looksIn.has(a.id) ? looksIn.get(a.id).rank - looksIn.get(b.id).rank || looksIn.get(a.id).at - looksIn.get(b.id).at || (a.id < b.id ? -1 : 1) : byWork(a, b)));
    for (const r of walk) {
      if ((r.job !== PROOF_JOB && holdsWork(db, r.ticket)) || live.has(r.id) || !moves(r)) continue; // a job still ends: its exit settles first
      const held = db.waitingStep(r.id);
      // A fault of a job on the other machine (a job that failed, a refused push of its branch, a job not taken) holds that run alone: its words are
      // no lock in this machine's clone and no outage here.
      // A merge that waits for its own checks (marked notGreen by the merge step) holds its own run only.
      if (held?.output?.kind === 'transient' && !held.output.remote) {
        if (!held.output.auth && !held.output.credit && isRepoFault(held.output.error)) heldRepos.add(db.ticket(r.ticket)?.repo ?? '');
        else if (!held.output.notGreen && !onTracker(held.output) && !onGithub(held.output) && !onPool(held.output) && !isPrPace({ message: String(held.output.error ?? '') })) faultRuns.push({ ticket: r.ticket, at: held.at ?? db.now(), output: held.output });
      }
      overRuns.delete(r.id);
      if (!ended(r, held)) continue;
      const may = mayGo(r, held, dead);
      mayAnswers.set(r.id, may); // nextDue reads the answer of this pass
      // 'cell': ready, and no free cell of its kind. It is kept in `lacking` like any run without a cell, with its mark of when it began
      // to wait, so a slot that frees up after this walk goes to it, not to a new build (live, 2026-12-23, OSS-4412). Any other no is not.
      if (may === 'cell') { const w = db.ticket(r.ticket) ?? { id: r.ticket }; lack(r, w, longestOf(r)); continue; }
      if (!may) continue;
      const look = !resumesIntoWork(db, r, held);
      // Too many looks go now: this one keeps its wait, and goes when one of them ends (its exit wakes the loop).
      if (look && looksGoing().length >= LOOKS_AT_ONCE) { mayAnswers.set(r.id, 'later'); looksWait = true; continue; }
      const back = may === 'far' ? await placedBack(r) : null;
      if (may === 'far' && !back) continue; // it keeps its place on the other machine and waits there
      const full = overRuns.has(r.id);
      // A run whose job the other machine did not take has no place (adapters/agent/cli.mjs): it is placed again, there or in a
      // free local cell, and waits while neither has room.
      const who = db.ticket(r.ticket) ?? { id: r.ticket };
      let again = back ?? (held?.output?.remote && db.kv(`${PLACE}${r.id}`) === null ? placeRun(db, who, { remote: far, total: layoutOf(lanes, slots, pools).total, longestMs: longestOf(r), held: farHeld, caps: caps(), full }) : placedAgain(r, held, full));
      // Over the total, a run on no cell of its own asks for a Railway cell only; one placed on the other machine already counts in the total.
      if (full && again === 'kept' && db.kv(`${PLACE}${r.id}`) === null) again = placeRun(db, who, { remote: far, total: layoutOf(lanes, slots, pools).total, longestMs: longestOf(r), held: farHeld, caps: caps(), full });
      if (again === 'kept' && !full) again = await placedAway(r, held);
      if (full && again !== 'burst') { if (burstOk(db, who, adapters.agent?.remoteSlots, longestOf(r))) wanted++; lack(r, who, longestOf(r)); continue; } // over the total: a Railway cell or wait
      if (!again) { if (burstOk(db, who, adapters.agent?.remoteSlots, longestOf(r))) wanted++; lack(r, who, longestOf(r)); continue; }
      if (again === 'kept' && !localCell(r, held)) { markSlotWait(db, r.id); lacking.push({ r, at: hereOk(r) ? 'local' : 'any' }); continue; }
      // A run that re-checks a wait keeps its stage; one sent back to a step has none to keep, so its ticket runs from this move.
      const move = () => db.moveRun(r.id, ['waiting'], 'running', { claimUntil: db.now() + ttl, owner, keepStage: !!held });
      if (!(again === 'kept' ? goes(r, held, move) : goOn(db, r, cellsOf(r), move, again !== 'local'))) { if (again === 'kept') { markSlotWait(db, r.id); lacking.push({ r, at: 'local', far: false }); } else lack(r, who, longestOf(r)); continue; }
      if (again === 'remote') db.kv(`${PLACE}${r.id}`, 'remote');
      if (again === 'burst') takeCell(db, r.id);
      db.kvDelete(`${SLOT_WAIT}${r.id}`); db.kvDelete(`${FAR_HELD}${r.id}`);
      saidResume(r, 'waiting');
      if (restartAt.delete(r.id)) db.kvDelete(`${RESTART}${r.id}`);
      db.kvDelete(`${MERGE_WAKE}${r.id}`); // the last answer stays: a change made while this run reads is seen by the next look
      launch(r.id, look); started++;
    }
    // A short fault of one run holds that run only (live, 2026-12-25: a cut answer of GitHub on one merge held every start with 12 slots free).
    // Every start waits only for an outage: a fault known to hit every run, or the same fault on two tickets in the last five minutes.
    const outageNow = outageOf(faultRuns, db.now());
    if (outageNow) outage ||= outageNow;
    const known = new Set(db.alarms().filter(a => a.key.startsWith('stuck:')).map(a => a.key));
    for (const [id, [ticket, why]] of dead) if (!known.delete(`stuck:${id}`)) db.alarm({ key: `stuck:${id}`, ticket, text: `The run of ${ticket} cannot go on: ${why}. Give the ticket a repository or a job, or cancel the run.` });
    for (const key of known) db.clearAlarm(key);
    releaseOldLookHolds(db); // a hold from the old look-again shape fault ends now
    clearStuckAlarms(db); // a held step's alarm goes when the step passes or the ticket ends
    clearEndedMergeAlarms(db); // a merge-stuck alarm goes when its ticket ends, whatever way it ended
    // A run that ended asks nothing more: the alarm that its failure could not be asked goes.
    for (const a of db.alarms().filter(x => x.key.startsWith('engine:ask:'))) if (!OPEN_RUN.includes(db.run(a.key.slice('engine:ask:'.length))?.state)) db.clearAlarm(a.key);
    // A busy machine starts no new slots this tick. A guard that hangs or fails reads as not busy: one stuck read must not stall the tick chain.
    const load = guard ? await bound(Promise.resolve().then(guard)).catch(e => { log(`load guard not read, taken as not busy: ${e.message ?? e}`); return null; }) : null;
    if (load?.busy) log(`busy, no new slots: ${load.reason}`);
    // A new run needs room on the disk for its worktree (minFreeGb). A disk that could not be read is not a low disk:
    // it holds new runs for this pass under its own reason.
    const room = load?.busy ? null : roomOnDisk();
    if (room) log(`${room}, no new slots`);
    db.setGuardReason(load?.busy ? `busy: ${load.reason}` : room || outage || null);
    // Before the picks: a ticket takes the repository it lacks, and work that nothing can move becomes a question to the owner.
    try {
      const owed = unstick(db, layoutOf(lanes, slots, pools), adapters, rules);
      if (owed) await bound(owed);
    } catch (e) { log(`stuck work not checked: ${e.message ?? e}`); }
    // A fault fix the engine ended unconfirmed opens again when the same fault comes again on a version that holds it (src/fault-watch.mjs).
    try { await faultReturns(db, adapters); } catch (e) { log(`fault returns not read: ${e.message ?? e}`); }
    try { reopenAgain(db, adapters.tracker); } catch (e) { log(`fault fixes not reopened: ${e.message ?? e}`); }
    // When each ticket no work stream runs began to wait: the status lists one held more than a day (src/router.mjs noLineStatus).
    try { markNoLine(db, layoutOf(lanes, slots, pools)); } catch (e) { log(`no-line holds not marked: ${e.message ?? e}`); }
    // The owner's answers on watch findings file their fix tickets before the picks (src/watch.mjs).
    try { const filing = answerFindings(db, adapters); if (filing) await bound(filing); } catch (e) { log(`watch findings not filed: ${e.message ?? e}`); }
    // The owner's answers on a build's findings file their fix tickets (src/build-findings.mjs).
    try { const asked = answerBuildFindings(db, adapters); if (asked) await bound(asked); } catch (e) { log(`build findings not filed: ${e.message ?? e}`); }
    await gap('starts');
    if (!room) started += startLooks();
    // Each outcome with due proofs gets one proof check run in its work stream, ahead of the builds that wait for the same slot
    // (src/proof-read.mjs). A paused stream skips them; a busy machine or a full stream keeps them pending.
    try { started += startProofChecks(load?.busy || !!room || outage); } catch (e) { log(`proof checks not started: ${e.message ?? e}`); }
    // With a burst block the burst is open until endsAt, unless the owner or the cost cap stopped it (src/burst.mjs).
    try { burstTick(db, adapters.agent?.burst); } catch (e) { log(`burst not counted: ${e.message ?? e}`); }
    // The burst's Railway cells start, stop and go down on demand (adapters/agent/railway.mjs).
    if (adapters.agent?.cells) { try { await bound(adapters.agent.cells.tick(db0, adapters.agent.burst)); } catch (e) { log(`burst cells not checked: ${e.message ?? e}`); } }
    // An open burst adds the cells no run holds to the picks, beside the heat-capped total (they run on Railway). A pick over that
    // total (`over`) may start only on a burst cell; with none free it waits and is counted, so a cell starts for it
    // (adapters/agent/railway.mjs). The withdraw plan counts the same slots, so no pass stops what this one starts: placed by the
    // Settings total, the picks over a hot Mac's cap started here and were withdrawn a second later, again and again.
    const B = adapters.agent?.burst && adapters.agent?.cells && openBurst(db) ? adapters.agent.burst : null, hot = heated(layoutOf(lanes, slots, pools));
    // The plan asks each ticket for a place before it gives it a slot (src/place.mjs seats): one with no free cell of its kind is
    // passed over and the next ticket that has one is picked, so a ticket that runs only here never keeps a free remote cell empty.
    const longestFor = t => longestAgentMs(runbookOf(t.job), adapters.agent?.limitMs);
    const seat = seats(db, { remote: far, total: layoutOf(lanes, slots, pools).total, held: farHeld, caps: caps(), longestOf: longestFor });
    // The runbook each job runs now is kept as a hash, so the restart rule sees a changed runbook as a change (src/restart-gate.mjs).
    await gap('clears');
    try {
      const was = db.recordedTickets(true), judged = new Set(db.tickets().filter(t => was.has(t.id) && ['new', 'ready'].includes(t.stage) && t.job).map(t => t.job));
      let changed = false;
      for (const job of Object.keys(runbooks).filter(j => judged.has(j))) { const h = hashOf(job); if (db.kv(`${RUNBOOK}${job}`) !== h) { db.kv(`${RUNBOOK}${job}`, h); changed = true; } }
      await fullCheck.run('clears', ['tickets', 'runs', 'entries', 'lines'], () => noteClears(db, [...OWN_CLOCK]), changed);
    } catch (e) { log(`restart rule not prepared: ${e.message ?? e}`); }
    await gap('plan');
    const { picks, refused } = scheduled(db, { ...hot, seat, ...(B && { extra: burstExtra() }) }, { busy: load?.busy || !!room || outage, held: heldRepos });
    try { await reportRefused(refused); } catch (e) { log(`refused starts not reported: ${e.message ?? e}`); }
    const laneSlots = id => [...layoutOf(lanes, slots, pools).lanes, ...layoutOf(lanes, slots, pools).pools].find(x => x.id === id)?.slots ?? null;
    wanted += seat.wanted;
    for (const { ticket, lane, over, side } of picks) {
      // With remote slots on, the run takes a cell: on the other machine, or here. The plan saw a free cell of its kind; when that
      // cell is gone by now, the run waits (src/place.mjs).
      const longestMs = longestFor(ticket);
      let where = placeRun(db, ticket, { remote: far, total: layoutOf(lanes, slots, pools).total, longestMs, held: farHeld, caps: caps(), full: !!over });
      if (!where) { if (burstOk(db, ticket, adapters.agent?.remoteSlots, longestMs)) wanted++; continue; }
      // A cell that frees up after the walk goes to a run that waits for one, unless this ticket is Urgent and that run is not.
      // A remote slot is kept only for a waiting run that may take one now: a run kept for this machine holds none of them.
      // One order for a free slot, by the age of the wait: a pick that has waited longer than a waiting run goes
      // before it, so a steady flow of resumed runs never keeps the front ticket of its stream waiting. A pick not yet found without
      // a slot has no mark, so it waits from now and every waiting run goes first, once.
      const pickSince = Number(db.kv(`${PICK_WAIT}${ticket.id}`) ?? Infinity);
      const older = x => Number(db.kv(`${SLOT_WAIT}${x.r.id}`) ?? Infinity) < pickSince;
      const markPick = () => { if (db.kv(`${PICK_WAIT}${ticket.id}`) === null) db.kv(`${PICK_WAIT}${ticket.id}`, db.now()); };
      const ahead = side ? [] : lacking.filter(x => urgentTicket(ticket.id) ? urgentRun(x.r) : older(x));
      // A waiting run that may use a free Railway cell goes there: it keeps no remote slot from a ticket that cannot use Railway.
      const onRailway = x => !!freeCell(db) && burstOk(db, db.ticket(x.r.ticket), far, longestFor(db.ticket(x.r.ticket) ?? ticket));
      const keep = where === 'local' ? ahead.filter(x => hereOk(x.r)).length : where === 'remote' ? ahead.filter(x => x.at === 'any' && x.far && !(!burstOk(db, ticket, far, longestMs) && onRailway(x))).length : 0;
      if (keep && where === 'local' && cells(db).local.length + keep >= Math.min(Math.max(0, layoutOf(lanes, slots, pools).total - (far?.slots ?? 0)), caps().local)) { markPick(); saidLeft(ticket.id, `local:${ahead.length}`, `${ticket.id} leaves a free local slot to ${ahead.length} waiting run${ahead.length === 1 ? '' : 's'}`); continue; }
      if (keep && where === 'remote' && seats(db, { remote: far, total: layoutOf(lanes, slots, pools).total, held: farHeld, caps: caps() }).free.remote <= keep) {
        // The slot stays for the waiting run; a new build that may use a free Railway cell takes that cell.
        if (!(freeCell(db) && burstOk(db, ticket, far, longestMs))) { markPick(); saidLeft(ticket.id, `remote:${keep}`, `${ticket.id} leaves a free remote slot to ${keep} waiting run${keep === 1 ? '' : 's'}`); continue; }
        where = 'burst';
      }
      leftSaid.delete(ticket.id); db.kvDelete(`${PICK_WAIT}${ticket.id}`);
      const runId = `${ticket.id}#${db.now()}-${++seq}`;
      const began = db.tx(() => {
        // The rule that lets this start is written with it. The plan already refused a start that nothing allows; a change since then refuses it here.
        const why = restartCheck(db, db.ticket(ticket.id), side ? sideStart(laneSlots(lane)) : { side: [...OWN_CLOCK], cap: laneSlots(lane), placed: true, holding: new Set([...workingRuns(db), ...db.runsIn('cancelling')].map(r => r.id)), elsewhere: on => (on.includes(THIS_MACHINE) ? where !== 'local' : where === 'local') });
        if (!why.ok) return false;
        const start = () => db.startRun({ id: runId, ticket: ticket.id, job: ticket.job, lane, ttl, owner, runbook: runbookOf(ticket.job), allowed: why.rule });
        // A run placed here takes its local cell with its start (src/place.mjs goOn).
        if (!(where === 'local' ? goOn(db, { id: runId, job: ticket.job }, cellsOf(), start) : start())) return false;
        if (where === 'remote') db.kv(`${PLACE}${runId}`, 'remote');
        if (where === 'burst') takeCell(db, runId); // placeRun saw the cell free, in this same pass
        db.upsertTicket({ id: ticket.id, source: ticket.source, lane });
        return true;
      });
      if (!began) continue;
      launch(runId); started++;
    }
    if (adapters.agent?.burst) db.kv(WANT, noRoomRecheck(db) ? Math.min(wanted, 1) : wanted);
    if (!(load?.busy || room || outage)) started += startFiling() + startReports();
    // The daily test stop (src/stops-unsaved.mjs): a throwaway repository, no agent and no run slot. Off unless the config of the engine asks (cfg.selfTest).
    if (cfg.selfTest && !chores.has('stops:selftest') && selfTestDue(db))
      chores.set('stops:selftest', selfTest(db0, cfg.selfTest === true ? {} : cfg.selfTest).catch(e => log(`test stop not run: ${e.message ?? e}`)).finally(() => { chores.delete('stops:selftest'); try { db.wake(); } catch {} }));
    if (!tmpSwept) { tmpSwept = true; try { db.triesRestart?.(); } catch (e) { log(`open tries not closed: ${e.message ?? e}`); } try { adapters.agent?.sweepTmp?.(db.openRuns().map(r => r.id)); } catch (e) { log(`run temp folders not swept: ${e.message ?? e}`); } } // once, at the engine's start
    await sweep();
    return started;
  }

  // A start that something tried with nothing changed since the last run ended (the start plan placed the ticket and the restart rule refused
  // it) goes through the engine's one failure route (src/diagnose.mjs): a fix ticket for the engine cause; with none to file, one alarm.
  // Once for each ticket and each unchanged record; a ticket the plan passed over is never reported.
  async function reportRefused(refused) {
    for (const [id, hold] of refused ?? []) {
      const key = `unchanged:${id}:${hold.run}`;
      if (hold.quiet || db.kv(key) !== null) continue; // a hold that names what it waits for (order, heat) is a wait, no fault
      db.kv(key, '1');
      const found = { where: 'engine', kind: 'restart-unchanged', cause: `The ticket was tried again with nothing changed since its last run ended (${hold.cause}). The engine refused the start. Whatever stops a run must also leave the ticket changed, or say what it waits for.` };
      let fix = null;
      try { fix = await fileFix(db, { ticket: id, run: hold.run, sid: 'start', error: hold.text, found }, adapters, rules); } catch (e) { log(`${id}: no fix filed for the refused start: ${e.message ?? e}`); }
      if (!fix) db.alarm({ key, ticket: id, text: `${id} was tried again with nothing changed: ${hold.text}. No fix ticket could be filed for it.` });
      log(`${id} start refused: ${hold.text}`);
    }
  }

  // An audit's approved picks wait for a shape: the outcome that holds the audit gets a filing-only run (src/filing.mjs), even while
  // its other children are open. One at a time for an outcome, and at most MAX_FILING at once; a run that failed waits `recheck`.
  const MAX_FILING = 2;
  // A work stream that is off or has 0 slots is paused: nothing in it starts, a look, filing or report run beside
  // the slots included. The withdraw plan stops any run there a second later, so a look that started anyway started again on the next
  // tick, for ever (live, 2026-12-20: 3,700 starts of one outcome's look in three hours, each a new agent session).
  const pausedLanes = () => {
    const L = layoutOf(lanes, slots, pools);
    const off = new Set([...L.lanes, ...L.pools].filter(x => modeOf(x) !== 'live' || x.slots === 0).map(x => x.id));
    const B = board(db, L);
    return t => { const at = B.route(t) ?? t.lane ?? null; return at != null && off.has(at); };
  };
  function startFiling() {
    if (!runbooks[FILING_JOB]) return 0;
    let n = 0, open = db.openRuns();
    const busy = new Set(open.map(r => r.ticket));
    let working = open.filter(r => r.job === FILING_JOB).length, route, paused;
    for (const holder of pendingByHolder(db).keys()) {
      if (working >= MAX_FILING || sideRoom(db, { side: sideJobs }) <= 0) break;
      const t = db.ticket(holder);
      if (!t || busy.has(holder) || t.intent === 'cancelled' || behindSign(holder)) continue;
      if ((paused ??= pausedLanes())(t)) continue;
      const last = db.runsOf(holder).filter(r => r.job === FILING_JOB).at(-1);
      if (last?.state === 'failed' && db.now() - (last.ended ?? last.started) < recheck) continue;
      route ??= board(db, layoutOf(lanes, slots, pools)).route;
      const runId = `${holder}#filing-${db.now()}-${++seq}`;
      const began = db.tx(() => {
        if (!db.startRun({ id: runId, ticket: holder, job: FILING_JOB, lane: route(t), ttl, owner, runbook: runbookOf(FILING_JOB) })) return false;
        return true;
      });
      if (!began) continue;
      log(`${holder} filing run ${runId}: an audit's approved picks wait`);
      launch(runId); n++; working++;
    }
    return n;
  }

  // A watcher's look that is due (src/watch.mjs: its next look, set by the last look that judged its line) starts at once, beside the
  // slots, like a filing or report run: a short code run, which a full queue must not push past its next look. A look withdrawn or
  // cancelled before its apply judged the line keeps the earlier next look, so the next one starts on this tick. Only a watcher that
  // has looked once: its first look takes a slot like any start.
  function startLooks() {
    const busy = new Set(db.openRuns().map(r => r.ticket));
    let n = 0, route, paused;
    for (const [id] of db.watched()) {
      const t = db.ticket(id);
      if (!t || !runbooks[t.job] || t.job !== WATCH_JOB || t.intent !== 'open' || busy.has(id) || holdReason(db, t)) continue;
      if ((paused ??= pausedLanes())(t)) continue;
      route ??= board(db, layoutOf(lanes, slots, pools)).route;
      const runId = `${id}#${db.now()}-${++seq}`;
      if (!db.startRun({ id: runId, ticket: id, job: t.job, lane: route(t) ?? t.lane ?? null, ttl, owner, runbook: runbookOf(t.job) })) continue;
      log(`${id} look ${runId}: its next look is due`);
      launch(runId); n++;
    }
    return n;
  }

  // The proof check (src/proof-read.mjs): one run for each outcome the scheduler named, beside the slots like any side job. The limit of
  // side jobs (sideJobs) bounds them, and the checks leave one place of it to the other side jobs, so a row of due proofs never keeps an
  // outcome's review waiting. A check past the limit stays pending and starts when one ends. A stream that has 0 slots reads nothing, and
  // each due proof gets the check-in "skipped: stream paused". A check whose run ended without counting (it failed or was cancelled)
  // ends, and its proofs are due again at once, twice in a row at most (src/proof-schedule.mjs checkFailed). No build and no heat cap
  // holds a check back (live, 2026-12-20: an every-6-hours look waited hours while the cap held the factory at 1 and a build held it).
  function startProofChecks(busy) {
    if (!runbooks[PROOF_JOB]) return 0;
    const most = Math.max(1, sideJobs - 1);
    let n = 0, paused, B, full, beside;
    for (const d of dueProofs(db)) {
      const t = db.ticket(d.outcome);
      if (d.run) { if (!OPEN_RUN.includes(db.run(d.run)?.state)) (d.live ? liveFailed : d.manual ? manualEnded : checkFailed)(db, d); continue; }
      // A build's last live check (src/live-check.mjs) is made for the run that waits, on a ticket a merge may have closed.
      if (!t || (d.live ? !liveWanted(db, t, d.live) : t.intent !== 'open')) { checkEnded(db, d.outcome); continue; }
      // A paused stream still has its proofs read, quietly: no why step runs, so nothing is filed for it.
      // Only a stream with no slot at all reads nothing.
      const quiet = (paused ??= pausedLanes())(t);
      if (busy) continue;
      full ??= layoutOf(lanes, slots, pools); B ??= board(db, full);
      const lane = B.route(t) ?? t.lane ?? null, cap = [...full.lanes, ...full.pools].find(x => x.id === lane)?.slots;
      // A check the owner asked for (d.manual: src/proof-read.mjs checkNow) starts in a paused stream too, and past the limit.
      if (lane != null && cap === 0 && d.live) { db.kv(`${HELD_ON}${d.outcome}`, 'its work stream has no slot'); continue; }
      if (lane != null && cap === 0 && !d.manual) { skipCheck(db, d); log(`${d.outcome} proof check skipped: its work stream is paused`); continue; }
      beside ??= sideRuns(db).filter(r => r.job === PROOF_JOB).length;
      if (!d.manual && (beside >= most || sideRoom(db, { side: sideJobs }) <= 0)) {
        db.kv(`${HELD_ON}${d.outcome}`, beside >= most ? `${beside} proof checks run now, the most at once (the setting sideJobs is ${sideJobs})` : `${sideJobs} of ${sideJobs} side jobs run now (the setting sideJobs)`);
        continue;
      }
      const heldOn = db.kv(`${HELD_ON}${d.outcome}`);
      db.kvDelete(`${HELD_ON}${d.outcome}`);
      const runId = `${d.outcome}#proof-${db.now()}-${++seq}`;
      const began = db.tx(() => {
        if (!db.startRun({ id: runId, ticket: d.outcome, job: PROOF_JOB, lane, ttl, owner, runbook: runbookOf(PROOF_JOB) })) return false;
        checkStarted(db, d.outcome, runId, { quiet });
        proofWaited(db, d, runId, heldOn);
        return true;
      });
      if (!began) continue;
      beside++;
      log(`${d.outcome} ${d.manual ? 'manual ' : ''}proof check ${runId}: line${d.lines.length > 1 ? 's' : ''} ${d.lines.join(', ')}`);
      launch(runId); n++;
    }
    return n;
  }

  // An outcome that closed gets its done report (src/report.mjs): one run at a time for an outcome, at most MAX_REPORTS at work at
  // once. A report run that waits on the owner does not count: two of them would stop every other report (a backfill of 80 did).
  const MAX_REPORTS = 2;
  function startReports() {
    if (!runbooks[REPORT_JOB]) return 0;
    const open = db.openRuns(), busy = new Set(open.map(r => r.ticket));
    let n = 0, working = open.filter(r => r.job === REPORT_JOB && r.state !== 'waiting').length, route, paused;
    const asked = askConstraints(db, { parentJob: adapters.tracker?.parentJob ?? 'review' }); // once: past reports get their Constraints
    if (asked) log(`${asked} saved report${asked === 1 ? '' : 's'} asked for again: each leaves out a constraint of its outcome`);
    for (const id of reportsDue(db, { parentJob: adapters.tracker?.parentJob ?? 'review' })) {
      if (working >= MAX_REPORTS || sideRoom(db, { side: sideJobs }) <= 0) break;
      if (busy.has(id)) continue;
      const t = db.ticket(id);
      if (t && (paused ??= pausedLanes())(t)) continue;
      route ??= board(db, layoutOf(lanes, slots, pools)).route;
      const runId = `${id}#report-${db.now()}-${++seq}`;
      const began = db.tx(() => {
        if (!db.startRun({ id: runId, ticket: id, job: REPORT_JOB, lane: route(t) ?? t.lane ?? null, ttl, owner, runbook: runbookOf(REPORT_JOB) })) return false;
        reportStarted(db, id);
        return true;
      });
      if (!began) continue;
      log(`${id} report run ${runId}: the outcome closed`);
      launch(runId); n++; working++;
    }
    return n;
  }

  // May a waiting run go on now? One that goes back to work that holds a slot takes a free slot like a new start (fits), so its
  // wake, retry or redo never withdraws a running build. An outcome's own run that the plan does not place (its open children hold
  // it, or a filing or report run) holds no planned slot and goes on at once: a sent-back one waited for ever. dead: run id ->
  // [ticket, why] for a run no plan will ever pick (a wait for a slot, a blocker or a child ends by itself; a ticket with no job never does).
  const overRuns = new Set(); // run ids let through by the burst `extra` alone: they may go only to a Railway cell
  // The Railway cells a run may still take beside the machine total: the same count for the start pass and for a waiting run (null: no open burst).
  function burstExtra() {
    const B = adapters.agent?.burst && adapters.agent?.cells && openBurst(db) ? adapters.agent.burst : null;
    return B ? Math.max(0, Math.min(B.maxCells, limitOf(db, 'burst', B.cells)) - cells(db).burst.length) : null;
  }
  const saidLeft = (id, state, text) => { if (leftSaid.get(id) !== state) { leftSaid.set(id, state); log(text); } };
  // true: it may go on. 'far': it holds a place on the other machine with no free slot there (the caller places it again, placedBack). 'cell': it keeps its place here and has no free local cell (the caller keeps it in `lacking`). false: any other reason.
  function mayGo(r, held, dead) {
    if (r.job === FILING_JOB || r.job === REPORT_JOB || r.job === PROOF_JOB || !resumesIntoWork(db, r, held)) return true;
    const why = readyHold(db, db.ticket(r.ticket) ?? { id: r.ticket });
    // A side job asks for no slot and no place, only for room under the limit of side jobs.
    if (!why && SIDE_JOBS.has(r.job)) return fits(db, heated(inMode('live')), r.ticket, { alone: held?.output?.kind === 'transient' });
    if (!why) {
      // The same free places as the start pass, made fresh for each ask: a ready ticket with no place uses no slot here either, and this
      // run is asked for the place it holds (the other machine, or here).
      const far = adapters.agent?.remoteSlots ?? null, place = db.kv(`${PLACE}${r.id}`);
      const seatNow = () => seats(db, { remote: far, total: layoutOf(lanes, slots, pools).total, held: farWas, caps: caps(), longestOf: t => longestAgentMs(runbookOf(t.job), adapters.agent?.limitMs) });
      // Only a run with a place it keeps is asked for it: one placed on the other machine, one that stays here. Any other run is asked by
      // localCell, which says on the board why it waits for a local cell.
      const holds = new Map([[r.ticket, place === 'remote' ? 'remote' : place === STAYS && db.kv(`${HERE}${r.ticket}`) === null && hereOk(r) ? 'local' : undefined]]);
      const alone = held?.output?.kind === 'transient', L = { ...heated(inMode('live')), holds };
      if (fits(db, { ...L, seat: seatNow() }, r.ticket, { alone })) return true;
      if (holds.get(r.ticket) === 'local') localCell(r, held); // it waits for a local cell: the board says why
      // The machine total is full: a run that may take a Railway cell goes on through the cells the start pass may still take (extra),
      // and only onto one of them (overRuns): it never takes a slot over the total here or on the other machine.
      const extra = burstExtra(), t = db.ticket(r.ticket);
      if (!(extra > 0) || !burstOk(db, t ?? { id: r.ticket }, adapters.agent?.remoteSlots, longestOf(r)) || !fits(db, { ...L, seat: seatNow(), extra }, r.ticket, { alone })) return holds.get(r.ticket) === 'local' ? 'cell' : holds.get(r.ticket) === 'remote' ? 'far' : false;
      if (holds.get(r.ticket) === 'remote') return 'far'; // a run placed on the other machine takes a Railway cell only by leaving it (placedBack)
      overRuns.add(r.id);
      return true;
    }
    if (held || db.children(r.ticket).length > 0) return true;
    if (why.code === 'nojob' || why.code === 'unknownrepo' || why.code === 'tworepos' || why.code === 'gate') dead?.set(r.id, [r.ticket, why.text]);
    return false;
  }

  // The held retries, the steps a new version runs again and the merge waits that are already over when this engine starts would all
  // go on in its first minute, each asking GitHub. More than a few go on spread over SPREAD_MS, each at its own share
  // (src/spread.mjs); any other wait goes as before (LOOKS_AT_ONCE). Kept in the database, so an engine that starts again soon does
  // not push a run back once more. An event or an answer still wakes at once.
  const RESTART = 'restart-spread:', restartAt = new Map(); // run -> { at: its step's time, from }
  let restarted = false;
  function spreadRestart() {
    restarted = true;
    const over = db.runsIn('waiting').map(r => ({ r, held: db.waitingStep(r.id) })).filter(x => x.held && (x.held.output?.kind === 'transient' || x.held.output?.rerun != null || mergeHold(x.held)) && db.now() >= waitAt(x.held, x.r.id) && !urgentByTree(db, db.ticket(x.r.ticket) ?? { id: x.r.ticket }));
    for (const k of db.kvKeys(RESTART)) if (!over.some(x => x.r.id === k.slice(RESTART.length))) db.kvDelete(k);
    if (over.length <= LOOKS_AT_ONCE) return;
    for (const { r, held } of over) {
      let had = null; try { had = JSON.parse(db.kv(`${RESTART}${r.id}`) ?? 'null'); } catch { /* given anew */ }
      const set = had?.at === held.at && had.from > db.now() - SPREAD_MS ? had : { at: held.at, from: spreadAt(db.now(), r.id) };
      restartAt.set(r.id, set);
      db.kv(`${RESTART}${r.id}`, JSON.stringify(set));
    }
  }
  // When a held step's wait ends by time (ms), read only from its `until` (src/until.mjs): Infinity when only a question, a ticket or
  // an event ends it. An event wait is checked again after `recheck` unless it says no recheck (a release wait ends at the updater pass).
  function waitAt(held, run) {
    const u = held?.output?.until;
    if (!held) return db.now();
    const spread = restartAt.get(run);
    if (spread && spread.at === held.at) return Math.max(spread.from, waitAt(held));
    return u?.kind === 'time' ? u.at : u?.kind === 'event' ? Math.min(Number.isFinite(u.at) ? u.at : Infinity, mergeLooked(held) ? held.at + SAFETY_MS : u.recheck !== false ? held.at + recheck : Infinity) : Infinity;
  }
  // A merge wait is looked at by the engine itself (mergeLookTick): no timer of it repeats, and it starts no job process until what it
  // waits for changed (OSS-5408). What wakes each value of said.on (ended and waitAt below; a person's answer wakes every one):
  //   said.on  | wakes on
  //   checks   | its pull request changed (the first answer of a run counts as a change); its pr.merged or check.finished event; a
  //            | named deadline (until.at: no start 5 min, green grace 10 min, a passing refusal, held alarm 60 min)
  //   merge    | as checks
  //   turn     | the look handed it the turn (handTurn); its pull request closed, conflicts or fails; a named
  //            | deadline; its own pr.merged event
  //   repair   | the look gave it a place (handRepairs); its pull request closed or conflicts no more; its own pr.merged event
  //   group    | the group's check moved on (the group code marks each run of the group); its pull request changed; its own events
  //   main,    | at once: only an older engine stored these, when a red main or a file main changed too held a merge
  //   files    |
  //   budget   | its own rule (src/actions-budget.mjs): no part of this look
  //   any      | when main's tip moved, the holder of the turn (with none waiting, one run on merge); every one but budget has a
  //            | safety look after 60 min
  // A step's error leaves no said: a transient fault waits for its time (notGreen becomes checks: src/runner.mjs
  // holdMerge); any other fault goes back to its build or is held on its question or time (src/runner.mjs waitStep).
  const MERGE_ON = ['checks', 'merge', 'turn', 'main', 'files', 'group', 'repair'];
  const mergeHold = held => held?.output?.until?.kind === 'event' && !!held.output.until.events?.includes('pr.merged') && !held.output.kind
    && MERGE_ON.includes(held.output.said?.on) && Number.isInteger(held.output.said?.pr);
  const mergeLooked = held => mergeHold(held) && !!(adapters.githubFor || adapters.github?.prStates);
  const MERGE_SIG = 'mlook:sig:', MERGE_WAKE = 'mlook:wake:', MERGE_AGAIN = 'mlook:again:', MERGE_DISAGREE = 'mlook:disagree:', MERGE_LOOK_MS = 30_000, TOLD_LOOK_MS = 5 * 60_000, SAFETY_MS = 60 * 60_000;
  const FLAGS = ['closed', 'conflict', 'failed'];
  const lookedAt = new Map(), limitedUntil = new Map(), redAt = new Map();
  const again = new Map(); // repository -> the pull requests whose runs a message told of: the repositories a message started the last look of: GitHub's list may be older than its message, so one more look follows
  const asking = new Set(); // the repositories whose messages are asked for now (src/hook-health.mjs)
  // The part of a kept answer that GitHub tells by a message: open or closed, head, armed, the runs. A conflict is worked out here.
  const hostPart = kept => { try { const [sig] = JSON.parse(kept); try { return JSON.stringify(JSON.parse(sig).slice(0, 4)); } catch { return sig; } } catch { return kept; } };
  let lookNext = null; // when the next look of a repository falls due (nextDue)
  const wakeMerge = id => { if (db.kv(`${MERGE_WAKE}${id}`) === null) db.kv(`${MERGE_WAKE}${id}`, '1'); };
  // The runs in a merge wait, by repository: the key is the hub's slug.
  function mergeWaits() {
    const groups = new Map();
    for (const r of db.runsIn('waiting')) {
      const held = db.waitingStep(r.id);
      if (!held || !mergeHold(held)) continue;
      const ticket = db.ticket(r.ticket);
      let hub; try { hub = adapters.githubFor?.(ticket, r.id) ?? adapters.github; } catch { wakeMerge(r.id); continue; }
      const key = hub?.slug ?? '';
      if (!groups.has(key)) groups.set(key, { hub, runs: [] });
      const { pr: n, on, red } = held.output.said;
      groups.get(key).runs.push({ id: r.id, ticket, n, on, at: held.at, old: on === 'main' || on === 'files' || !!red });
    }
    return groups;
  }
  // Could this run start now? One that could not (open questions, a hold, a stop) is left out of the line for the turn.
  function mayStart() {
    const moves = mover();
    return id => {
      const r = db.run(id);
      return r?.state !== 'waiting' || (!(r.job !== PROOF_JOB && holdsWork(db, r.ticket)) && moves(r) && mayGo(r, db.waitingStep(id)) === true);
    };
  }
  // A read beside the tick: one at a time for a name, and the engine wakes when it ends.
  function beside(name, work) {
    if (chores.has(name) || stopping) return;
    chores.set(name, work().catch(e => log(`${name} failed: ${e.message ?? e}`)).finally(() => { chores.delete(name); try { db.wakeSoon(); } catch {} }));
  }
  // What one repository's read says, against the last answers: a run whose own pull request changed is marked to start. A first answer
  // counts as a change, as the run's own read may be older. One that waits for the turn starts only for a state that sends it away.
  // unheard: no message told of a change since this time (the look before), so a change found now had none.
  function applyLook(key, asked, list, unheard = null) {
    const group = mergeWaits().get(key);
    if (!group) return;
    const got = new Map(list.map(p => [p.number, p])), closed = new Set();
    let disagree = 0, silent = null; // waiting runs whose wait says checks while the read says failed, and no change woke them
    for (const { id, n, on, at } of group.runs) {
      if (!asked.has(n)) continue; // it began to wait while this read ran: the next one reads it
      const p = got.get(n);
      if (!p) continue; // it could not be read: no change
      const sig = p.signature ?? 'unread', flags = FLAGS.filter(f => p[f] || (f === 'closed' && sig === 'closed'));
      if (flags.includes('closed')) closed.add(id);
      const now = JSON.stringify([sig, flags]), was = db.kv(`${MERGE_SIG}${id}`);
      if (was !== null && hostPart(was) !== hostPart(now)) silent ??= `a change of pull request #${n}`;
      if (db.kv(`${MERGE_SIG}${id}`) === now) { if (flags.includes('failed') && on === 'checks') {
        // The stored wait says checks, the read says failed, and the change is already marked seen: a reaction that did not store its
        // new state. The run is woken again (not within a look of its own last change, which the checks may still be catching up with),
        // once for each answer: a check that failed while another still runs reads so for as long as that one runs, and the run that
        // read it and waits on had a job started about every minute.
        disagree++;
        if (db.now() - at > 2 * MERGE_LOOK_MS && db.kv(`${MERGE_AGAIN}${id}`) !== now) db.tx(() => { wakeMerge(id); db.kv(`${MERGE_AGAIN}${id}`, now); });
      }
      continue;
    }
      // The wake and the seen mark are stored together: a stop between them never leaves a change seen and no run woken.
      db.tx(() => { if (on === 'repair' ? flags.includes('closed') || !flags.includes('conflict') : on !== 'turn' || flags.length) wakeMerge(id); db.kv(`${MERGE_SIG}${id}`, now); });
    }
    if (db.kv(`${MERGE_DISAGREE}${group.hub.slug}`) !== String(disagree)) db.kv(`${MERGE_DISAGREE}${group.hub.slug}`, String(disagree));
    // A moved main changes no pull request's signature, yet may leave a green one behind: the holder of the turn reads, else one green one.
    // The one that just merged or closed is woken by its own change and brings nothing up to date: another is picked.
    const moved = noteMain(db, group.hub.slug, list.find(p => p.main)?.main);
    if (moved) silent ??= 'a new commit on main';
    if (silent && unheard !== null) adapters.heard?.suspect(key, silent, unheard);
    if (!moved) return;
    const may = mayStart();
    for (const xs of Map.groupBy(group.runs, x => x.ticket.repo ?? '').values()) {
      const open = xs.filter(x => !closed.has(x.id) && may(x.id)), holder = turnHolder(db, xs[0].ticket);
      const one = open.find(x => x.id === holder) ?? open.find(x => x.on === 'merge');
      if (one) wakeMerge(one.id);
    }
  }
  // A look at main takes what was told of it, and gives it back when it read nothing.
  function lookRed(key, hub) {
    const heard = adapters.heard, told = heard?.toldMain(key);
    heard?.takeMain(key);
    beside(`merge-red:${key}`, async () => { try { await lookMain(mainCtx(hub, {})); } catch (e) { if (told) heard.giveBackMain(key); log(`main of ${hub?.slug}: ${e.message ?? e}`); } });
  }
  // One read for each repository of all its waiting pull requests, beside the tick, then what the database alone says (the turn, the
  // red main). Only a run it marks starts. A look that finds nothing writes nothing and sends nothing.
  function mergeLookTick() {
    lookNext = null;
    const soon = at => { lookNext = Math.min(lookNext ?? Infinity, at); };
    let may;
    // With GitHub's messages coming in (src/hook-health.mjs), a message starts the look and the timed one is a slow backup. Two looks are
    // never closer than MERGE_LOOK_MS, so many messages cost no more than the timer did.
    const heard = adapters.heard, groups = mergeWaits();
    for (const key of asking) if (!groups.has(key)) { heard?.wants(key, []); asking.delete(key); }
    for (const [key, { hub, runs }] of groups) {
      if (heard && key) { heard.wants(key, runs.map(x => x.n)); asking.add(key); }
      const live = !!key && !!heard?.live(key), mainGap = live && !heard.toldMain(key) ? TOLD_LOOK_MS : 0;
      if (hub?.prStates) {
        // A run with no answer yet is looked at soon: what was told of its pull request before it began to wait was heard by nobody.
        const fresh = live && runs.some(x => db.kv(`${MERGE_SIG}${x.id}`) === null);
        const gap = () => (live && !fresh && !again.has(key) && !heard.told(key) ? TOLD_LOOK_MS : MERGE_LOOK_MS);
        // The kept answers of runs that ended go.
        for (const head of [MERGE_SIG, MERGE_AGAIN]) for (const k of db.kvKeys(head)) if (!['running', 'waiting', 'interrupted'].includes(db.run(k.slice(head.length))?.state)) db.kvDelete(k);
        const name = `merge-look:${key}`, due = () => Math.max((lookedAt.get(key) ?? -Infinity) + gap(), limitedUntil.get(key) ?? -Infinity);
        if (db.now() >= due() && !chores.has(name)) {
          const before = lookedAt.get(key), told = live && heard.told(key), second = again.get(key), others = live ? heard.take(key) : [], named = live ? heard.takeRuns(key) : [];
          again.delete(key);
          if (told) again.set(key, named);
          lookedAt.set(key, db.now());
          beside(name, async () => {
            const asked = runs.map(x => x.n);
            try { applyLook(key, new Set(asked), (await bound(hub.prStates(asked, { others, runs: [...named, ...(second ?? [])] }))) ?? [], live && !told && !second && before !== undefined ? before : null); }
            catch (e) {
              if (told) heard.giveBack(key, others, named);
              if (e?.retryAt > db.now()) limitedUntil.set(key, e.retryAt); // a spent limit: no wake, and no look before its reset
              log(`merge look of ${key || 'a repository'} not read: ${e.message ?? e}`);
            }
          });
        }
        if (due() > db.now() || !chores.has(name)) soon(due()); // while it reads, its end wakes the engine
      }
      for (const x of runs) if (x.old) wakeMerge(x.id); // a wait of an older engine: nothing holds it any more
      if (hub?.mainRun && !offRepos(db).includes(String(hub.slug))) {
        // Main may turn red, or pass again, with no event to say so: its tip is looked at again until its own checks have ended, while a merge is armed or waits.
        const due = () => Math.max(nextMainLook(db, hub.slug), (redAt.get(key) ?? -Infinity) + Math.max(mainGap, LOOK_GAP_MS));
        if (db.now() >= due()) { redAt.set(key, db.now()); lookRed(key, hub); }
        soon(due());
      }
      for (const xs of Map.groupBy(runs, x => x.ticket.repo ?? '').values()) {
        if (xs.some(x => x.on === 'repair')) for (const id of handRepairs(db, xs[0].ticket, may ??= mayStart())) wakeMerge(id);
        if (!xs.some(x => x.on === 'turn')) continue;
        const next = handTurn(db, xs[0].ticket, may ??= mayStart());
        if (xs.some(x => x.id === next && x.on === 'turn')) wakeMerge(next);
      }
    }
  }

  // Has what a held step waits for come? A question wait ends at its answer, or at the engine's decision (src/questions.mjs,
  // settleChoice); one without `answer` also when it closes (the same fault's question on another ticket). A failure's own question
  // ends only at its answer: a question his tracker move closed with no answer never gets one, and a job started for it read no answer
  // and waited again (live, 2026-12-20). An event wait ends at one of its events on the ticket, or at an answer since it began. A merge
  // wait also ends at a merge of another ticket of its repository (live, 2026-12-22: a pull request left in conflict by it slept).
  function ended(r, held) {
    if (!held || db.now() >= waitAt(held, r.id)) return true;
    if (onTracker(held.output) && trackerUp > held.at) return true; // the tracker answered since the step began to wait
    if (liveAnswered(db, held)) return true;
    const u = held.output?.until;
    if (u?.kind === 'question') return db.entries(u.ticket, 'answer').some(a => a.round === u.round) || db.entrySeq(`decided:${u.ticket}:${u.round}`) > 0
      || (!u.answer && db.openQuestion(u.ticket)?.round !== u.round);
    if (u?.kind === 'ticket') { const t = db.ticket(u.ticket); return !t || CLOSED_STAGE.includes(t.stage); }
    if (u?.kind === 'event') {
      const events = mergeHold(held) && ['turn', 'repair'].includes(held.output.said.on) ? u.events.filter(e => e === 'pr.merged') : u.events;
      return (events.length > 0 && db.eventSeen(r.ticket, held.at, events)) || (mergeHold(held) && db.kv(`${MERGE_WAKE}${r.id}`) !== null)
        || (!mergeLooked(held) && u.events.includes('pr.merged') && db.mergedBeside(r.ticket, held.at))
        || db.entries(r.ticket, 'answer').some(a => a.at >= held.at);
    }
    return u?.kind !== 'time'; // no way out named: the writer refuses it (src/db.mjs setStep)
  }

  // A wait ends when what it waits for is gone (src/moot.mjs). Board things are read each tick; a repository, pull request or release at most
  // once an hour. A read that fails keeps the wait. A run whose repository is gone ends with its work saved and one question that names it.
  async function mootTick() {
    const readers = readersOf({ db, adapters, rules });
    const repoGone = async (r, t, why) => {
      db.moveRun(r.id, ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'norepo', stop: { reason: 'norepo', on: [] } });
      const repo = t.repo;
      ask(db, r.ticket, { need: { kind: 'ticket' }, quoted: true, class: 'owner', text: `Does the repository ${repo} exist again?`, body: `The run of ${r.ticket} waited for something in ${repo}, and ${why}. Nothing can run there, so the run ended. Its work is saved.`,
        choices: [{ label: 'It exists again', description: `${r.ticket} starts again from its saved work.` }, { label: 'Move the ticket', description: `Change the repository label of ${r.ticket}; it starts there.` }], suggestion: 'Check the repository on the code host, then answer It exists again or move the ticket.', evidence: why, classes: rules.classes });
    };
    try { await bound(mootCheck(db, { readers: { ...readers, machine: hostname() }, save: r => saveKept(r, 'moot-wait'), repoGone, live })); } catch (e) { log(`moot check failed: ${e.message ?? e}`); }
  }
  // A run that waited more than 48 hours is let go (src/old-waits.mjs): its work saved, the run ended by age, its question kept or asked once.
  async function oldWaitTick() {
    const readers = { ...readersOf({ db, adapters, rules }), machine: hostname() };
    const save = async r => { await saveKept(r, 'age'); return db.entries(r.ticket, 'saved').some(e => e.body?.run === r.id && e.body.whole === true); };
    const askOwner = (ticket, q) => ask(db, ticket, { need: { kind: 'ticket' }, quoted: true, class: 'owner', classes: rules.classes, ...q });
    try { await bound(oldWaitCheck(db, { readers, save, askOwner, live })); } catch (e) { log(`age check failed: ${e.message ?? e}`); }
  }
  // A step held by a tracker's rate limit (src/error-kind.mjs isTrackerLimit): an older step's words say it too.
  // The words of a fault with ids and numbers taken out, so the same fault on two tickets reads the same.
  const faultKey = o => String(o.error ?? '').replace(/\b[A-Z]{2,}-\d+\b/g, '').replace(/^\d+ runs? (is|are)/, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 120);
  const outageOf = (runs, now) => {
    const wide = runs.find(f => isMachineFault({ ...f.output, message: String(f.output.error ?? ''), claudeAuth: f.output.auth, claudeCredit: f.output.credit }));
    if (wide) return `held: ${wide.ticket} waits out a fault of the whole machine (${String(wide.output.error ?? 'no words').slice(0, 120)}), so no new run starts`;
    const recent = runs.filter(f => f.at >= now - OUTAGE_WINDOW_MS);
    for (const f of recent) {
      const same = [...new Set(recent.filter(g => faultKey(g.output) === faultKey(f.output)).map(g => g.ticket))];
      if (same.length >= 2) return `held: an outage, the same fault on ${same.join(', ')} (${String(f.output.error ?? 'no words').slice(0, 120)}), so no new run starts`;
    }
    return null;
  };
  const onTracker = o => o?.kind === 'transient' && isTrackerLimit({ tracker: o.tracker, message: String(o.error ?? '') });
  // A step held by GitHub's rate limit holds no start either (src/error-kind.mjs isGithubLimit). It has no probe: it goes on at its retry
  // time. The board line names the limit and its end (the latest retry time of the steps held on it) and goes with the last of them.
  const onGithub = o => o?.kind === 'transient' && !o.remote && isGithubLimit({ message: String(o.error ?? '') });
  // A failed GitHub token pool (adapters/github.mjs lender) stops reads of GitHub alone: it holds the runs that need one, never a new start.
  const onPool = o => o?.kind === 'transient' && !o.remote && POOL_FAULT_TEXT.test(String(o.error ?? ''));
  // The Actions budget hold (src/actions-budget.mjs): its own pass, so the ticket that carries the question needs no look.
  async function budgetTick() {
    const hubOf = id => adapters.githubFor?.(db.ticket(id), db.runsOf(id).findLast(r => db.pr(r.id))?.id) ?? adapters.github;
    if (!adapters.github && !adapters.githubFor) return;
    const view = async (id, pr) => {
      const v = await hubOf(id).pr(pr);
      if (v.checks.pending.length || !v.checks.failing.length) return 'started';
      try { await hubOf(id).checks(pr); return 'started'; } catch (e) { return e?.budget ? 'refused' : 'started'; }
    };
    await bound(budgetPass(db, { rerun: (id, pr) => hubOf(id).rerunFailed(pr), view })).catch(() => {});
  }
  function githubTick() {
    const key = 'engine:github-limit', said = db.alarms().find(a => a.key === key);
    const ends = db.runsIn('waiting').map(r => db.waitingStep(r.id)).filter(h => onGithub(h?.output) && h.output.retryAt > db.now()).map(h => h.output.retryAt);
    if (!ends.length) { if (said) db.clearAlarm(key, { counted: false }); return; } // a limit that ends by itself is no recovery
    const text = `GitHub rate limit until ${new Date(Math.max(...ends)).toISOString().slice(11, 16)} UTC: steps that need GitHub wait, new builds start.`;
    if (said?.text !== text) db.alarm({ key, text, until: Math.max(...ends), cause: 'rate-limit' });
  }
  // The time the tracker last answered with no limit in force (0: limited, or never): a probe goes out only while a step waits on
  // it and the tracker has not answered since (the client sends at most one a minute, adapters/tracker/core.mjs). The limit's board line names its end and the kind of
  // call that spent the most in the last hour; it goes when the limit ends.
  async function trackerTick() {
    const T = adapters.tracker;
    if (!T?.limit) return 0;
    let st = T.limit();
    const held = db.runsIn('waiting').map(r => db.waitingStep(r.id)).filter(h => onTracker(h?.output));
    if (held.some(h => !(st?.okAt > h.at)) && T.probe) st = await bound(Promise.resolve().then(() => T.probe())).catch(() => st) ?? st;
    const top = st?.calls?.[0], key = 'engine:tracker-limit', said = db.alarms().find(a => a.key === key);
    if (st?.until) {
      const clock = new Date(st.until).toISOString().slice(11, 16) + ' UTC';
      const text = `${T.name ?? 'tracker'} rate limit until ${clock}: steps that need the tracker wait, new builds start.${top ? ` Most calls in the last hour: ${top.kind} (${top.count}).` : ''}`;
      if (!said || !said.text.startsWith(text.split(' Most calls')[0])) db.alarm({ key, text, until: st.until, cause: 'rate-limit' });
    } else if (said) db.clearAlarm(key, { counted: false });
    return st?.until ? 0 : st?.okAt ?? 0;
  }
  // The runbook a new run keeps. One that cannot load is not kept: the job meets the same fault and the start-fail count handles it.
  function runbookOf(job) { try { return bundleOf(runbooks, job); } catch { return undefined; } }
  // The hash of what runbookOf gives, made once for the same runbook objects: a reload gives new ones (configure).
  function hashOf(job) {
    const rb = runbookOf(job), top = runbooks?.[job], parts = Object.values(rb?.children ?? {});
    let had = top && hashes.get(top);
    if (!had || had.parts.length !== parts.length || had.parts.some((p, i) => p !== parts[i])) {
      had = { parts, hash: createHash('sha256').update(JSON.stringify(rb)).digest('hex') };
      if (top) hashes.set(top, had);
    }
    return had.hash;
  }
  // The longest agent step of a run that goes on: the runbook it started with (src/place.mjs longestAgentMs).
  function longestOf(r) { let rb; try { rb = db.runbookOf(r.id) ?? runbookOf(r.job); } catch {} return longestAgentMs(rb, adapters.agent?.limitMs); }

  // How long until the next deadline falls due (ms, 0 = now), or null when none is pending. The caller arms one timer for it
  // after every tick, so no deadline waits for a slow poll.
  function nextDue() {
    const now = db.now();
    const at = [];
    const held = pausedUntil();
    if (!paused && held > now && held !== Infinity) at.push(held); // a paused tick settles neither a capacity pause nor a wait
    // A paused tick reads no event and retakes no claim, so a failed event's retry stays in the past: not listed while paused.
    // A retry the last tick's read already reached is an event it skipped (a note behind a stop sign, one an agent still reads): what
    // frees it wakes the loop itself, so listing it armed a timer that ticked once a second while nothing was due.
    const retry = paused ? null : db.nextEventRetry(eventsReadAt);
    if (retry != null) at.push(retry);
    // While a pause, a capacity pause or a stop holds, tick returns before it retakes a claim or resumes a wait: listing those
    // deadlines (also under the clock-jump grace) would arm a 0 ms timer for the whole pause.
    const idle = paused || stopping || now < held;
    const graced = t => (now < graceUntil ? Math.max(t, graceUntil + 1) : t);
    const noRoom = !idle && roomOnDisk();
    for (const r of idle || noRoom ? [] : db.runsIn('running')) if (r.claim_until != null && (!live.has(r.id) || live.get(r.id).child)) at.push(graced(live.has(r.id) ? r.claim_until + ttl + 1 : r.claim_until));
    for (const r of db.runsIn('cancelling')) {
      const h = live.get(r.id);
      if (h?.child) at.push(now + (h.cancelAt ? Math.max(0, h.cancelAt + pol('cancelKill') + 1 - Date.now()) : 0));
      else if (!h) at.push(r.claim_until ?? 0);
    }
    // A watched outcome's next look (src/watch.mjs) starts a review with no event to wake the loop.
    const watch = paused || idle ? null : watchDue(db);
    if (watch != null) at.push(watch);
    // A watcher's look that counts as missed raises its alarm on this timer (src/watch.mjs), with no event to wake the loop.
    const missed = paused || idle ? null : missedDue(db, now, { ...DEFAULT_POLICY, ...policy }, resumed);
    if (missed != null) at.push(missed);
    const clock = paused || idle ? null : proofClockDue(db, now);
    if (clock != null) at.push(clock);
    if (!paused && !idle && lookNext != null) at.push(lookNext);
    if (!paused && !idle && looksWait) at.push(looksGoing()[0] ?? now);
    const moves = mover();
    for (const r of paused || idle ? [] : db.runsIn('waiting')) {
      if ((r.job !== PROOF_JOB && holdsWork(db, r.ticket)) || !moves(r)) continue;
      const held = db.waitingStep(r.id);
      if ((mayAnswers.has(r.id) ? mayAnswers.get(r.id) : mayGo(r, held)) !== true) continue;
      if (Number.isFinite(waitAt(held, r.id))) at.push(waitAt(held, r.id));
    }
    return at.length ? Math.max(0, Math.min(...at) - now) : null;
  }

  async function settle() {
    while (live.size || chores.size) await Promise.all([...live.values()].map(h => h.done).concat([...chores.values()]));
  }

  // Start no new job. Running steps get `grace` ms to finish; the run then stops before its next step and
  // is kept for resume. A job still running after the grace is killed; its run resumes at that step.
  async function shutdown({ grace = pol('grace') } = {}) {
    stopping = true;
    for (const h of live.values()) if (h.child) signal(h.child, 'SIGTERM', false);
    const timeout = sleep(grace, { unref: true });
    await Promise.race([settle(), timeout]);
    timeout.stop();
    for (const [id, h] of live) {
      if (h.child) signal(h.child, 'SIGKILL', true);
      if (db.moveRun(id, ['running'], 'interrupted')) { const r = db.run(id); if (r) await saveKept(r, 'engine-shutdown'); }
    }
    await Promise.race([Promise.all([...live.values()].filter(h => h.child).map(h => h.done)), sleep(2000, { unref: true })]);
    return { left: live.size };
  }

  // Hand the running jobs to the next engine process (an update restart): start no new job, and stop none. Each job keeps its own
  // process group and claim and writes its own end state; the next controller resumes a run only if its job dies.
  async function handoff({ grace } = {}) {
    stopping = true;
    if (!proc) return shutdown({ grace });
    const ids = [...live.keys()];
    for (const h of live.values()) h.child?.unref();
    live.clear();
    if (adoptedAwake || ids.length) awake?.release?.();
    return { handed: ids };
  }

  return { settleExit, tick, nextDue, isPaused: () => paused, wasFull: fullCheck.wasFull, configure, settle, shutdown, handoff, live: () => [...live.keys()] };
}
