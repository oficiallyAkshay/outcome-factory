// The controller loop: read events, reclaim expired claims, plan slots, start jobs, resume waiting jobs.
// A tick never waits on a job. Each job runs in its own process when `process` is set (in this process otherwise),
// renews its claim with a heartbeat, and writes its own end state. A run whose job died resumes at its first
// unfinished step: on the next tick when this controller saw the death, or when the claim runs out.
import { reapJob } from './proc-start.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statfsSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { schedule, inMode as modeLayout, ideal, openQuestion, hasPr, board, mayMove } from './router.mjs';
import { executeRun, backoff, bundleOf, kindOf, cancelRun, withDeadline } from './runner.mjs';
import { DEFAULT_POLICY } from './policy.mjs';

import { takeNote, repost, answer } from './questions.mjs';
import { layoutOf } from './lanes.mjs';
import { createOutcome, isOutcomeHead, addGoal } from './outcomes.mjs';
import { intentOfStage, OPEN_RUN } from './stage.mjs';
import { MERGE_LATER } from '../adapters/github.mjs';

const OUTAGE_HOLDS = 12; // faults in a row that a step waits out before the engine says so
// A wait that no event woke is checked again after this long: the slow fallback for a missed webhook.
// A job that dies before any step writes is resumed with a growing wait, and fails the run after this many tries.
const JOB_PROCESS = join(dirname(fileURLToPath(import.meta.url)), 'job-process.mjs');

export const START_FAILS = DEFAULT_POLICY.startFails;
// Free bytes on the volume that holds a path (the nearest folder that exists, so a worktree root not made yet counts).
export function freeBytes(path) {
  let p = path;
  while (!existsSync(p) && dirname(p) !== p) p = dirname(p);
  const s = statfsSync(p);
  return s.bavail * s.bsize;
}

export function createController(db, cfg) {
  let { lanes = [], slots = 1, pools = [], paused = false, runbooks = {}, code = {}, waits = {}, adapters = {}, rules = {}, log = () => {}, policy = {}, ttl = policy.claimTtl ?? DEFAULT_POLICY.claimTtl, guard, awake, recheck = policy.recheck ?? DEFAULT_POLICY.recheck,
    minFreeGb = 5, workDir = '.', disk = () => freeBytes(workDir) } = cfg;
  const pol = k => policy[k] ?? DEFAULT_POLICY[k]; // the one policy: a key the caller leaves out reads the engine default
  const bound = p => withDeadline(() => p, pol('callTimeout'), 'call');
  // Hot reload: swap lanes, pools, slots, paused and runbooks between ticks; a running job keeps what it started with.
  const configure = next => { ({ lanes = lanes, slots = slots, pools = pools, paused = paused, runbooks = runbooks } = next); db.wake(); }; // a reload (a cleared pause) wakes the tick
  // process: { db: <database file>, engine: <engine module>, config: <config file> } runs each job as a child process.
  const proc = cfg.process ?? null;
  const live = new Map(); // run id -> { done: Promise, child? }
  const chores = new Map(); // event key -> the note being read
  const owner = cfg.owner ?? `controller:${process.pid}:${randomUUID().slice(0, 8)}`;
  let seq = 0;
  let stopping = false;
  // A laptop sleep or a clock step moves the wall clock (which claims use) but not the monotonic one, and every job's
  // heartbeat timer restarts after wake. Healthy claims then look lapsed for one beat. When the wall gap since the last
  // tick exceeds the monotonic gap by more than `clockJump`, no claim is reclaimed or killed until a ttl has passed.
  const mono = cfg.mono ?? (() => performance.now());
  const clockJump = pol('clockJump');
  let lastWall = null, lastMono = null, graceUntil = 0;
  // Every account exhausted: the pool wrote the time to the database, so no new job starts until then and a restart does
  // not forget it. The pause and the last start guard (busy or low disk) are read by the API too; a change tells it (onGate).
  const pausedUntil = () => db.capacityUntil() ?? 0;
  const gate = cfg.onGate ?? (() => {});
  db.on('change', k => { if (k === 'gate') gate(); });
  // Runs that ended after the swept watermark still get their worktree removed (see sweep); the runs whose removal
  // failed are kept too. Both live in meta, so a restart after a long sleep forgets neither.
  const unswept = new Set(JSON.parse(db.meta('unswept') ?? '[]'));
  const keepUnswept = () => db.meta('unswept', unswept.size ? JSON.stringify([...unswept]) : null);
  function handle(ev) {
    const p = ev.payload;
    if (ev.type === 'ticket.upsert') {
      // The tracker states intent only: open, held (a state the config does not map), closed or cancelled. A stage
      // name stands for its intent; 'running' and 'waiting' are only open, since a run, not the tracker, makes them.
      // The stage is derived from the intent and the runs; a reopen (closed or cancelled, then open) is a restart.
      // A payload that carries both (a whole ticket row) states its intent by a stage that differs from the stored one.
      // A ticket the adapter refuses (such as two repo labels) is kept with no job; the reason is a finding, once.
      const { stage, refused, ...rest } = p;
      const before = db.ticket(p.id)?.stage;
      const said = stage !== undefined && (p.intent === undefined || stage !== before);
      const t = { ...rest, ...(said ? { intent: intentOfStage(stage) } : {}), source: ev.source };
      // A head from the app or the command line with no job, or a job with no runbook, is an outcome: the one
      // create verb makes it reviewable.
      if (isOutcomeHead({ ...db.ticket(p.id), ...t }, runbooks)) createOutcome(db, t, { job: adapters.tracker?.parentJob });
      else db.upsertTicket(t);
      if (refused) db.addEntry({ ticket: p.id, kind: 'finding', body: { error: refused }, key: `refused:${p.id}:${refused}` });
      // A stopped ticket the tracker moves to a state mapped to 'ready' starts again; an "In Progress" echo does not.
      if (stage === 'ready' && before === 'stopped') db.reopen(p.id, ev.source);
    }
    if (ev.type === 'ticket.done' && ev.ticket) db.setIntent(ev.ticket, 'closed');
    // The owner's commands, from the app, the command line and the stray sweep: each door appends one event, and this is where it applies.
    if (ev.type === 'cancel') { try { cancelRun(db, p.run); } catch (e) { if (!e.apiError) throw e; } } // a run that moved on meanwhile: nothing left to cancel
    if (ev.type === 'restart') db.reopen(ev.ticket);
    // An answer that drives nothing (a round that is not open, words that name no choice) is kept as a note.
    if (ev.type === 'answer' && !answer(db, ev.ticket, p)) db.addEntry({ ticket: ev.ticket, kind: 'note', body: { text: [p.choice, p.text].filter(Boolean).join(': '), read: null }, key: `n:${ev.ticket}:${ev.key}` });
    if (ev.type === 'goal') addGoal(db, p, { id: ev.ticket, job: adapters.tracker?.parentJob });
    // A note is read by the agent only on a ticket the engine works (an open question or a run of its own);
    // any other note is kept as it is, and so is a note the intake marked untrusted (its author may not drive a run).
    // Reading every comment on a busy board costs one agent call each.
    const worked = t => openQuestion(db, t) || db.runsOf(t).length > 0;
    if (ev.type === 'note' && ev.ticket && ev.source !== 'chat' && (p.untrusted || !worked(ev.ticket))) {
      db.addEntry({ ticket: ev.ticket, kind: 'note', body: { text: p.text, read: null }, key: `n:${ev.ticket}:${ev.key}` });
      return null;
    }
    return ev.type === 'note' && ev.ticket
      ? takeNote(db, ev.ticket, { id: ev.key, text: p.text, source: ev.source, thread: p.thread ?? null }, { interpret: adapters.agent?.interpret, reply: adapters })
      : null;
  }

  function launch(runId) {
    // The machine stays awake while any job runs (the platform adapter's sleep blocker).
    awake?.acquire();
    const launched = db.now();
    const handle = {}; // this launch's own entry: an end acts on the run only while the entry is still this one
    if (!proc) {
      const done = executeRun(db, runId, { runbooks, code, waits, adapters, rules, policy }, { ttl, stopping: () => stopping, log })
        .then(res => ({ lost: res?.state === 'lost' }), e => { log(`${runId} ${e.message ?? e}`); return { fault: true }; }) // a job process exits 2 on the same throw
        .then(({ lost, fault }) => {
          const mine = live.get(runId) === handle;
          if (mine) live.delete(runId);
          awake?.release();
          if (mine && !lost) settleExit(runId, launched, fault ? 2 : 0, null); // the same settle as a job process that ended
          db.wake(); // the slot is free: wake the tick
        });
      handle.done = done; live.set(runId, handle);
      return;
    }
    const args = ['--disable-warning=ExperimentalWarning', JOB_PROCESS, '--db', proc.db, '--run', runId, '--engine', proc.engine, '--ttl', String(ttl)];
    if (policy.jobKill != null) args.push('--kill-grace', String(policy.jobKill));
    if (proc.config) args.push('--config', proc.config);
    // Its own process group, so a cancel also stops what the step started (an agent, a shell).
    const child = spawn(proc.node ?? process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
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

  // One settle for a job that ended, in a child process or in this one: a cancel completes; a run left 'running'
  // (the job died) lapses its claim so the next tick resumes it.
  function settleExit(runId, launched, code, signal) {
    const run = db.run(runId);
    if (run?.state === 'cancelling') settleCancel(run);
    else if (run && run.state !== 'running') db.setStartFails(runId, 0); // it moved on (a wait): the count starts again
    else if (run?.state === 'running') {
      // The job died: let its claim lapse so the next tick resumes the run. A job that died before any step wrote
      // (a full disk, a newer schema, a crash at load) is counted: it resumes after a growing wait, then fails the run.
      // Exit 2 is a local fault (a full disk, a locked database): it backs off and counts whatever the job wrote first.
      const localFault = code === 2;
      // Exit 3: the job could not load (a half-edited module or runbook). That is the environment's fault, not the run's:
      // the run is not charged. One global count sets a growing wait for every run, and the first one is logged as an alarm.
      if (code === 3) {
        const g = Number(db.meta('loadfaults') ?? 0) + 1;
        db.meta('loadfaults', g);
        const wait = backoff(g, pol('stepBackoff'), pol('stepBackoffMax'));
        db.moveRun(runId, ['running'], 'running', { claimUntil: db.now() + wait });
        db.alarm({ key: 'engine:load', text: `a job could not load (fault ${g}): the runs resume after ${Math.round(wait / 1000)} s and are not charged` });
        log(`${runId} job could not load (fault ${g}); resumes in ${Math.round(wait / 1000)} s, not charged to the run`);
        return;
      }
      const wrote = db.runSteps(runId).some(s => s.at >= launched);
      const progressed = wrote && !localFault;
      const n = progressed ? 0 : db.startFails(runId) + 1;
      db.setStartFails(runId, n);
      if (progressed) { db.meta('loadfaults', null); db.clearAlarm('engine:load'); } // a job that wrote steps shows the loader works again
      if (n >= pol('startFails')) {
        const error = `job ${runId} died ${n} times ${wrote ? 'on a local fault' : 'before any step wrote'} (${signal ?? code})`;
        if (db.moveRun(runId, ['running'], 'failed')) db.addEntry({ ticket: run.ticket, kind: 'finding', body: { state: 'failed', error } });
        log(error);
      } else {
        const wait = backoff(n, pol('stepBackoff'), pol('stepBackoffMax'));
        db.moveRun(runId, ['running'], 'running', { claimUntil: n ? db.now() + wait : 0 });
        log(`${runId} job ended (${signal ?? code}); resumes ${n ? `in ${Math.round(wait / 1000)} s` : 'next tick'}`);
      }
    }
  }

  function signal(child, sig, group) {
    try { process.kill(group ? -child.pid : child.pid, sig); } catch { try { child.kill(sig); } catch {} }
  }

  function settleCancel(run) {
    db.moveRun(run.id, ['cancelling'], 'cancelled');
    log(`${run.ticket} cancelled`);
    db.wake(); // the cancelled run's slot is free
  }

  // A run can end outside its job: a cancel of a waiting run, a job that could not load.
  // Each such run's worktree is removed here; the runner removes the worktree of a run it ends itself.
  async function sweep() {
    if (!adapters.agent?.finish) return;
    const since = Number(db.meta('swept_at') ?? db.now() - pol('sweepLookback')), mark = db.now();
    // A done run is here too: its job may have died between the end of the run and the removal.
    const runs = new Map(db.runsEndedSince(since).map(r => [r.id, r]));
    for (const id of unswept) { const r = db.run(id); if (r) runs.set(id, r); }
    for (const r of runs.values()) {
      if (live.has(r.id)) continue;
      try { await bound(adapters.agent.finish({ run: r.id, done: r.state === 'done', ticket: db.ticket(r.ticket) ?? { id: r.ticket } })); unswept.delete(r.id); }
      catch (e) { unswept.add(r.id); log(`${r.id} worktree not removed: ${e.message ?? e}`); }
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

  // Each mode plans on its own: lanes and pools in another mode keep their tickets but get no slot.
  // A plan-only lane records each pick once and starts nothing, so it takes no slot from a live lane.
  const inMode = m => modeLayout(layoutOf(lanes, slots, pools), m);

  // After a change the owner makes (the tracker stops a ticket, a lane goes off or plan-only) the builds that may no
  // longer move stop at once and go back to ready; a build the tracker stopped stays stopped. A build that other work
  // merely outranks finishes. A waiting run is left alone: it holds no slot and its pull request may still merge.
  // Why the disk holds new runs, or null when it has room.
  function roomOnDisk() {
    let free;
    try { free = disk(); } catch (e) { return `the disk could not be read: ${e.message ?? e}`; }
    return free < minFreeGb * 2 ** 30 ? `low disk: ${(free / 2 ** 30).toFixed(1)} GB free` : null;
  }

  // May this ticket's work move now (router.mayMove)? One question for the start of a run, the resume of a waiting run
  // and the stop of a running one. A closed ticket still finishes a waiting run, and a running one that has a pull request.
  const mover = () => {
    const L = layoutOf(lanes, slots, pools), B = board(db, L);
    return r => { const t = db.ticket(r.ticket); return !!t && (mayMove(t, B, L) || (t.stage === 'done' && (r.state === 'waiting' || hasPr(db, r.id)))); };
  };

  // Only the owner stops work that has begun: the tracker stopping the ticket, or the lane going off. A build that
  // other work now outranks keeps going; the engine releases only a claim that has started no step.
  function withdraw() {
    const keep = new Set(ideal(db, inMode('live')).map(p => p.ticket.id));
    const checking = db.checkingRuns();
    const moves = mover();
    for (const r of db.runsIn('running', 'interrupted')) {
      const t = db.ticket(r.ticket);
      if (!t || checking.has(r.id) || (t.stage === 'done' && hasPr(db, r.id)) || keep.has(t.id)) continue;
      if (moves(r) && db.runSteps(r.id).length) continue;
      const byTracker = t.intent === 'cancelled' || t.intent === 'closed';
      // The reason is a field of the run, written with the move, so a crash cannot leave one without the other.
      if (!db.moveRun(r.id, ['running', 'interrupted'], 'cancelling', byTracker ? {} : { reason: 'withdrawn' })) continue;
      if (!byTracker) db.addEntry({ ticket: t.id, kind: 'withdrawn', body: { run: r.id }, key: `withdrawn:${r.id}` });
      log(`${t.id} withdrawn: ${byTracker ? 'the tracker stopped it' : 'other work ranks ahead of it now'}`);
    }
    // A withdrawn build is ready again as soon as its run has ended: the derived stage counts a withdrawn run as no stop.
  }

  // Paused (config paused): every running session ends, its ticket ready again once the pause lifts (a withdrawn run
  // is no stop), and every armed merge is disarmed so nothing lands, whatever state its run is in (a run that was
  // re-checking its merge wait is withdrawn above, and its pull request is still disarmed). The arm step then reads MERGE_LATER, so the
  // merged wait arms it again when the run resumes.
  async function hold() {
    for (const r of db.runsIn('running', 'interrupted')) {
      if (!db.moveRun(r.id, ['running', 'interrupted'], 'cancelling', { reason: 'withdrawn' })) continue;
      db.addEntry({ ticket: r.ticket, kind: 'withdrawn', body: { run: r.id, paused: true }, key: `withdrawn:${r.id}` });
      log(`${r.ticket} withdrawn: paused`);
    }
    await disarmArmed([...OPEN_RUN, 'cancelled'], 'paused');
  }

  // Disarm the pull request of each run that has one, in the given run states. The pull request number is the fact
  // (the arm step's output is not: a redo erases it, a MERGE_LATER wait arms on its own, a killed arm step stores
  // nothing), and disarmMerge is safe on a pull request that is not armed. A run of an ended state is disarmed once
  // (recorded under a meta key, since its steps cannot be written, migration 25); a live run once per pause.
  // A live run's arm step then reads MERGE_LATER.
  const disarmedHold = new Set();
  async function disarmArmed(states, why) {
    for (const { id: run, state } of db.armedRuns(...states)) {
      const live = OPEN_RUN.includes(state);
      // The once-per-pause memory is keyed by run and state: a run that moves to 'cancelled' in the pause (its in-flight
      // arm landed after the first disarm) is disarmed again, under the ended-run record.
      const holdKey = `${run}:${state}`;
      if (disarmedHold.has(holdKey)) continue;
      // A short fault waits out its retry time; it never counts toward the give-up.
      if (Number(db.meta(`disarmwait:${run}`) ?? 0) > db.now()) continue;
      const ticket = db.ticket(db.run(run).ticket);
      const steps = db.runSteps(run);
      const n = db.pr(run);
      if (n === null) continue;
      // The arm step names the alarm: the one that reads armed or MERGE_LATER, else the one that is called arm.
      const armId = (steps.find(x => x.output === 'armed' || x.output === MERGE_LATER) ?? steps.find(x => /(^|\/)arm$/.test(x.id)))?.id ?? 'arm';
      const done = () => {
        db.meta(`disarmwait:${run}`, null); db.meta(`disarmfail:${run}`, null); db.meta(`disarmtransient:${run}`, null);
        if (live) { disarmedHold.add(holdKey); for (const x of steps) if (x.output === 'armed') db.setStep(run, x.id, 'done', MERGE_LATER); }
        else db.meta(`disarmed:${run}`, 1);
      };
      try {
        await bound(Promise.resolve((adapters.githubFor?.(ticket) ?? adapters.github)?.disarmMerge?.(n)));
        done();
        log(`${ticket.id} merge disarmed: ${why}`);
      } catch (e) {
        log(`${ticket.id} merge not disarmed: ${e.message ?? e}`);
        // A short fault (rate limit, server, network) is tried again after its retry time or a growing back-off, with no
        // cap: giving up would leave the pull request armed. A fault that keeps failing for good (a repository no longer
        // mapped) is tried a few times, then given up with one alarm, so the scan does not call the tracker on every tick.
        if (kindOf(e) === 'transient') {
          const n = Number(db.meta(`disarmtransient:${run}`) ?? 0) + 1;
          db.meta(`disarmtransient:${run}`, n);
          db.meta(`disarmwait:${run}`, e?.retryAt ?? db.now() + backoff(n, pol('stepBackoff'), pol('stepBackoffMax')));
          continue;
        }
        const tries = Number(db.meta(`disarmfail:${run}`) ?? 0) + 1;
        if (tries < 5) db.meta(`disarmfail:${run}`, tries);
        else {
          db.alarm({ key: `disarm:${run}:${armId}`, ticket: ticket.id, text: `gave up disarming the merge of ${run} after ${tries} tries: ${e.message ?? e}` });
          done();
        }
      }
    }
  }

  // Cancels: stop the job if it runs here; end the run if no job holds it any more.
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

  // One event that throws (an agent that is down, a payload the schema refuses, a locked database) must not stop the
  // tick, or it is retried first on every tick and nothing else ever runs. It is tried again after a back-off; after
  // five tries it is recorded as a finding and marked handled.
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
  // Read the pending events. A paused engine reads only the owner's commands: none calls an agent or starts a job.
  const COMMANDS = new Set(['cancel', 'restart', 'answer', 'goal']);
  function readEvents(only = null) {
    for (const ev of db.pendingEvents()) {
      if (chores.has(ev.key) || (only && !only.has(ev.type))) continue;
      let reading;
      try { reading = handle(ev); } catch (e) { failed(ev, e); continue; }
      if (!reading) { db.markHandled(ev.key); continue; }
      // Reading a note (and writing a reply) calls an agent: it runs beside the tick, and the note is handled once
      // it is read; then the controller wakes, as an answer may resume a run. An engine that stops first reads it
      // again on its next start.
      chores.set(ev.key, reading.then(() => db.markHandled(ev.key), e => failed(ev, e)).finally(() => { chores.delete(ev.key); db.wake(); }));
    }
  }

  async function tick() {
    if (!paused) disarmedHold.clear();
    if (paused) { readEvents(COMMANDS); await hold(); endCancels(); await sweep(); return 0; }
    readEvents();
    holdAdopted();
    withdraw();
    // A run left waiting on a ticket the tracker stopped is cancelled: no job holds it, so it ends now, and a later
    // reopen finds no waiting run in its way. A closed ticket is not: the engine's own pull request says 'Closes <id>',
    // so the tracker closes the ticket on merge, and the run must still read the merge and finish its last steps.
    for (const r of db.runsIn('waiting')) {
      const t = db.ticket(r.ticket);
      if (t?.intent !== 'cancelled' || !db.moveRun(r.id, ['waiting'], 'cancelled')) continue;
      log(`${r.ticket} waiting run ${r.id} cancelled: the tracker stopped the ticket`);
    }
    endCancels();
    // A cancelled run must not leave its pull request armed: it would merge while the tracker says stopped.
    await disarmArmed(['cancelled'], 'cancelled');
    // A question whose tracker post failed is posted again, paused or not: the owner still has to see it.
    await bound(repost(db, adapters, rules)).catch(e => log(`questions not reposted: ${e.message ?? e}`));
    if (stopping) return 0;
    if (db.now() < pausedUntil()) return 0;
    db.setCapacityUntil(null); // the pause ran out: the board reads it as gone
    const wall = db.now(), m = mono();
    if (lastWall != null && (wall - lastWall) - (m - lastMono) > clockJump) {
      graceUntil = wall + ttl;
      log(`clock jump or sleep of ${Math.round(((wall - lastWall) - (m - lastMono)) / 1000)} s seen: claims are not judged for ${Math.round(ttl / 1000)} s`);
    }
    lastWall = wall; lastMono = m;
    const grace = wall < graceUntil;
    let started = 0;
    // A run whose job died, or that a shutdown stopped between steps, resumes under the same id.
    // The claim is compare-and-set, so of two controllers only one takes a run.
    // No resume while the disk is short: a job that died on a full disk would only die again.
    const resumeRoom = roomOnDisk();
    if (resumeRoom) log(`${resumeRoom}, no resumes`);
    for (const r of db.runsIn('interrupted', 'running').filter(r => r.state === 'interrupted' || r.claim_until < db.now())) {
      if (resumeRoom) break;
      if (grace && r.state === 'running') continue;
      if (live.has(r.id)) {
        // A job whose heartbeat stopped (a wedged loop, a stopped process) never exits and holds its slot: once its
        // claim has been lapsed for a whole ttl, its process group is killed and the exit handler resumes the run.
        const h = live.get(r.id);
        if (h.child && r.state === 'running' && r.claim_until < db.now() - ttl) { log(`${r.id} job wedged: killed`); signal(h.child, 'SIGKILL', true); }
        continue;
      }
      const took = r.state === 'interrupted'
        ? db.moveRun(r.id, ['interrupted'], 'running', { claimUntil: db.now() + ttl, owner })
        : db.claim(r.id, { owner, ttl });
      if (!took) continue;
      // The job of an earlier engine process (after a handoff or a restart) may still be alive and writing in the
      // worktree: its group stops before the new job starts.
      if (r.state === 'running' && reapJob(r)) log(`${r.id} earlier job killed on takeover`);
      // A shutdown stopped this run on purpose (a restart, an update): its cut-off step is not counted as a crash.
      if (r.state === 'interrupted') db.interruptSteps(r.id);
      launch(r.id); started++;
    }
    // A waiting run resumes only when what it waits for came: its retry time, an answer on its ticket, or an
    // event its wait names (a merged pull request, a finished check) on its ticket since it last checked. A wait no
    // event woke is checked again after `recheck`. Its finished steps are skipped.
    let wanted; // the tickets a fresh plan picks, read once and only when a run with no wait left needs it
    const moves = mover();
    // A hold is never silent: the outage alarm stands while any waiting step has waited out OUTAGE_HOLDS faults in a row.
    const stuck = db.runsIn('waiting').map(r => db.waitingStep(r.id)?.output).filter(o => o?.faults >= OUTAGE_HOLDS);
    const said = db.alarms().find(a => a.key === 'engine:outage');
    if (stuck.length) {
      const text = `${stuck.length} run${stuck.length === 1 ? ' is' : 's are'} held by a fault that keeps coming back: ${String(stuck[0].error).slice(0, 200)}`;
      if (said?.text !== text) db.alarm({ key: 'engine:outage', text });
    } else if (said) db.clearAlarm('engine:outage');
    let outage = false; // a run held on a machine-wide fault counts as busy: no new run starts beside it
    for (const r of db.runsIn('waiting')) {
      if (openQuestion(db, r.ticket) || live.has(r.id) || !moves(r)) continue; // a job still ends: its exit settles first
      const held = db.waitingStep(r.id);
      if (held?.output?.kind === 'transient') outage = true;
      // No step left to wait on (a redo after failed checks): the run goes back to agent work, which needs a slot.
      // It resumes only when the planner would pick its ticket, so withdraw() never cancels it on the next tick.
      if (!held && !(wanted ??= new Set(ideal(db, inMode('live')).map(p => p.ticket.id))).has(r.ticket)) continue;
      const out = held?.output ?? {};
      const due = !held || db.now() >= waitAt(held) || (!out.retryAt && (db.entries(r.ticket, 'answer').some(a => a.at >= held.at)
        || (out.wake && db.eventSeen(r.ticket, held.at, out.wake))));
      if (!due) continue;
      if (!db.moveRun(r.id, ['waiting'], 'running', { claimUntil: db.now() + ttl, owner, keepStage: true })) continue;
      // The ticket keeps its stage while a wait is checked; the runner marks it running when real work starts again.
      launch(r.id); started++;
    }
    // A busy machine (CPU or memory, from the platform adapter's guard) starts no new slots this tick.
    // A guard that hangs or fails reads as not busy, so one stuck read cannot stall the serial tick chain.
    const load = guard ? await bound(Promise.resolve().then(guard)).catch(e => { log(`load guard not read, taken as not busy: ${e.message ?? e}`); return null; }) : null;
    if (load?.busy) log(`busy, no new slots: ${load.reason}`);
    // A new run needs room on the disk for its worktree (minFreeGb, default 5). A disk that could not be read is not
    // a low disk: it holds new runs for this pass under its own reason, and is read again on the next.
    const room = load?.busy ? null : roomOnDisk();
    if (room) log(`${room}, no new slots`);
    db.setGuardReason(load?.busy ? `busy: ${load.reason}` : room);
    const { live: picks, planOnly } = schedule(db, layoutOf(lanes, slots, pools), { busy: load?.busy || !!room || outage });
    for (const { ticket, lane } of planOnly)
      db.addEntry({ ticket: ticket.id, kind: 'plan', body: { lane, job: ticket.job, rank: ticket.rank }, key: `plan:${lane}:${ticket.id}` });
    for (const { ticket, lane } of picks) {
      const runId = `${ticket.id}#${db.now()}-${++seq}`;
      // One transaction: the run starts and the ticket takes its lane.
      const began = db.tx(() => {
        if (!db.startRun({ id: runId, ticket: ticket.id, job: ticket.job, lane, ttl, owner, runbook: runbookOf(ticket.job) })) return false;
        db.upsertTicket({ id: ticket.id, source: ticket.source, lane });
        return true;
      });
      if (!began) continue;
      launch(runId); started++;
    }
    await sweep();
    return started;
  }

  // When a waiting run is due on its own clock: now with no held step, else its retry time or the recheck after the step.
  // tick adds the wake events and answers that bring a wait due earlier; nextDue arms its timer for this time.
  function waitAt(held) { return !held ? db.now() : held.output?.retryAt ?? held.at + recheck; }

  // The runbook a new run keeps. A runbook that cannot load is not kept here: the job meets the same fault and the start-failure count handles it.
  function runbookOf(job) { try { return bundleOf(runbooks, job); } catch { return undefined; } }

  // How long until the next deadline the database or this controller holds falls due (ms, 0 = now), or null when
  // none is pending: a retry time, a failed event's retry, an expired claim, the end of a capacity pause, the 15 s cancel escalation, the
  // recheck of a wait. The caller arms one timer for it after every tick, so no deadline waits for a slow poll.
  function nextDue() {
    const now = db.now();
    const at = [];
    const held = pausedUntil();
    if (!paused && held > now && held !== Infinity) at.push(held); // a paused tick settles neither a capacity pause nor a wait
    // A paused tick reads no event and retakes no claim, so a failed event's retry stays in the past: not listed while paused.
    const retry = paused ? null : db.nextEventRetry(); // a failed note or answer: its retry, not the next slow poll
    if (retry != null) at.push(retry);
    // While a pause, a capacity pause or a stop holds, tick returns before it retakes a claim or resumes a wait: those
    // deadlines stay in the past, so listing them would arm a 0 ms timer for the whole pause. A clock-jump grace
    // window skips expired running claims the same way, so they are due when it ends.
    const idle = paused || stopping || now < held;
    const graced = t => (now < graceUntil ? Math.max(t, graceUntil + 1) : t);
    // tick resumes nothing while the disk is short, so a lapsed claim is not due then (it would arm a 0 ms timer).
    const noRoom = !idle && roomOnDisk();
    for (const r of idle || noRoom ? [] : db.runsIn('running')) if (r.claim_until != null && (!live.has(r.id) || live.get(r.id).child)) at.push(graced(live.has(r.id) ? r.claim_until + ttl + 1 : r.claim_until));
    for (const r of db.runsIn('cancelling')) {
      const h = live.get(r.id);
      if (h?.child) at.push(now + (h.cancelAt ? Math.max(0, h.cancelAt + pol('cancelKill') + 1 - Date.now()) : 0));
      else if (!h) at.push(r.claim_until ?? 0);
    }
    let wanted;
    const moves = mover();
    for (const r of paused || idle ? [] : db.runsIn('waiting')) {
      if (openQuestion(db, r.ticket) || !moves(r)) continue;
      const held = db.waitingStep(r.id);
      // A run with no step left to wait on resumes only when the planner picks its ticket (as tick does).
      if (!held && !(wanted ??= new Set(ideal(db, inMode('live')).map(p => p.ticket.id))).has(r.ticket)) continue;
      at.push(waitAt(held));
    }
    return at.length ? Math.max(0, Math.min(...at) - now) : null;
  }

  // Wait until every job started so far, and every note being read, has ended.
  async function settle() {
    while (live.size || chores.size) await Promise.all([...live.values()].map(h => h.done).concat([...chores.values()]));
  }

  // Start no new job. Running steps get `grace` ms to finish; the run then stops before its next step and
  // is kept for resume. A job still running after the grace is killed; its run resumes at that step.
  async function shutdown({ grace = pol('grace') } = {}) {
    stopping = true;
    for (const h of live.values()) if (h.child) signal(h.child, 'SIGTERM', false);
    let timer;
    const timeout = new Promise(ok => { timer = setTimeout(ok, grace); timer.unref?.(); });
    await Promise.race([settle(), timeout]);
    clearTimeout(timer);
    for (const [id, h] of live) {
      if (h.child) signal(h.child, 'SIGKILL', true);
      db.moveRun(id, ['running'], 'interrupted');
    }
    await Promise.race([Promise.all([...live.values()].filter(h => h.child).map(h => h.done)), new Promise(ok => setTimeout(ok, 2000).unref())]);
    return { left: live.size };
  }

  // Hand the running jobs to the next engine process (an update restart): start no new job, and stop none.
  // Each job runs in its own process group, keeps renewing its claim and writes its own end state, so no work is
  // lost and none waits. The next controller leaves a run alone while its claim holds, and resumes it at its
  // first unfinished step only if its job dies. Jobs that run in this process cannot outlive it: they shut down.
  async function handoff({ grace } = {}) {
    stopping = true;
    if (!proc) return shutdown({ grace });
    const ids = [...live.keys()];
    for (const h of live.values()) h.child?.unref();
    live.clear();
    if (adoptedAwake || ids.length) awake?.release?.();
    return { handed: ids };
  }

  return { settleExit, tick, nextDue, isPaused: () => paused, configure, settle, shutdown, handoff, live: () => [...live.keys()] };
}
