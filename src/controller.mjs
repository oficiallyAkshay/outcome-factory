// The controller loop: read events, reclaim expired claims, plan slots, start jobs, resume waiting jobs.
// A tick never waits on a job. Each job runs in its own process when `process` is set (in this process otherwise),
// renews its claim with a heartbeat, and writes its own end state. A run whose job died resumes at its first
// unfinished step: on the next tick when this controller saw the death, or when the claim runs out.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plan, ideal, openQuestion } from './router.mjs';
import { executeRun, CLAIM_TTL } from './runner.mjs';
import { takeNote, repost } from './questions.mjs';
import { modeOf, layoutOf } from './lanes.mjs';
import { createOutcome, isOutcomeHead } from './outcomes.mjs';
import { intentOfStage } from './stage.mjs';
import { MERGE_LATER } from '../adapters/github.mjs';

// A wait that no event woke is checked again after this long: the slow fallback for a missed webhook.
export const RECHECK = 10 * 60_000;
const JOB_PROCESS = join(dirname(fileURLToPath(import.meta.url)), 'job-process.mjs');

export function createController(db, cfg) {
  let { lanes = [], slots = 1, pools = [], paused = false, runbooks = {}, code = {}, waits = {}, adapters = {}, log = () => {}, policy = {}, ttl = policy.claimTtl ?? CLAIM_TTL, guard, awake, recheck = policy.recheck ?? RECHECK,
    minFreeGb = 5, disk = () => { const s = statfsSync('.'); return s.bavail * s.bsize; } } = cfg;
  // Hot reload: swap lanes, pools, slots, paused and runbooks between ticks; a running job keeps what it started with.
  const configure = next => ({ lanes = lanes, slots = slots, pools = pools, paused = paused, runbooks = runbooks } = next);
  // process: { db: <database file>, engine: <engine module>, config: <config file> } runs each job as a child process.
  const proc = cfg.process ?? null;
  const live = new Map(); // run id -> { done: Promise, child? }
  const chores = new Map(); // event key -> the note being read
  const owner = cfg.owner ?? `controller:${process.pid}:${randomUUID().slice(0, 8)}`;
  let seq = 0;
  let stopping = false;
  let pausedUntil = 0; // a capacity event: every account is exhausted, so no new job starts until then
  let swept = null; // runs that ended after this time still get their worktree removed (see sweep)
  // Every run move writes its ticket's stage, so only a stage an older engine stored can differ: heal it once here.
  db.healStages();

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
      if (isOutcomeHead({ ...db.ticket(p.id), ...t }, runbooks)) createOutcome(db, t);
      else db.upsertTicket(t);
      if (refused) db.addEntry({ ticket: p.id, kind: 'finding', body: { error: refused }, key: `refused:${p.id}:${refused}` });
      // A stopped ticket the tracker moves to a state mapped to 'ready' starts again; an "In Progress" echo does not.
      if (stage === 'ready' && before === 'stopped') db.reopen(p.id, ev.source);
    }
    if (ev.type === 'ticket.done' && ev.ticket) db.setIntent(ev.ticket, 'closed');
    if (ev.type === 'capacity') pausedUntil = p.state === 'exhausted' ? (p.until ?? Infinity) : 0;
    // A note is read by the agent only on a ticket the engine works (an open question or a run of its own);
    // any other note is kept as it is. Reading every comment on a busy board costs one agent call each.
    const worked = t => openQuestion(db, t) || db.runs('ticket=?', t).length > 0;
    if (ev.type === 'note' && ev.ticket && ev.source !== 'chat' && !worked(ev.ticket)) {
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
    if (!proc) {
      const done = executeRun(db, runId, { runbooks, code, waits, adapters, policy }, { ttl, stopping: () => stopping, log })
        .catch(e => log(`${runId} ${e.message ?? e}`))
        .finally(() => { live.delete(runId); awake?.release(); });
      live.set(runId, { done });
      return;
    }
    const args = ['--disable-warning=ExperimentalWarning', JOB_PROCESS, '--db', proc.db, '--run', runId, '--engine', proc.engine, '--ttl', String(ttl)];
    if (proc.config) args.push('--config', proc.config);
    // Its own process group, so a cancel also stops what the step started (an agent, a shell).
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
    const done = new Promise(ok => child.on('exit', (code, signal) => {
      live.delete(runId);
      awake?.release();
      const run = db.run(runId);
      if (run?.state === 'cancelling') settleCancel(run);
      else if (run?.state === 'running') {
        // The job died mid-step: let its claim lapse so the next tick resumes the run.
        db.moveRun(runId, ['running'], 'running', { claimUntil: 0 });
        log(`${runId} job ended (${signal ?? code}); resumes next tick`);
      }
      ok({ code, signal });
    }));
    live.set(runId, { done, child });
  }

  function signal(child, sig, group) {
    try { process.kill(group ? -child.pid : child.pid, sig); } catch { try { child.kill(sig); } catch {} }
  }

  function settleCancel(run) {
    db.moveRun(run.id, ['cancelling'], 'cancelled');
    log(`${run.ticket} cancelled`);
  }

  // A run can end outside its job: a cancel of a waiting run, a job that could not load, a paused run superseded.
  // Each such run's worktree is removed here; the runner removes the worktree of a run it ends itself.
  async function sweep() {
    if (!adapters.agent?.finish) return;
    const since = swept ?? db.now() - 24 * 3600_000;
    swept = db.now();
    for (const r of db.runs(`state IN ('failed','cancelled','paused','superseded') AND ended >= ?`, since)) {
      if (live.has(r.id)) continue;
      try { await adapters.agent.finish({ run: r.id, done: false, ticket: db.ticket(r.ticket) ?? { id: r.ticket } }); }
      catch (e) { log(`${r.id} worktree not removed: ${e.message ?? e}`); }
    }
  }

  // Runs that a job from an earlier engine process still holds (an update handed them over): the machine stays
  // awake for them too, and they are left alone while their claim holds.
  let adoptedAwake = false;
  function holdAdopted() {
    const held = db.runs(`state='running' AND claim_until >= ?`, db.now()).some(r => !live.has(r.id));
    if (held !== adoptedAwake) { adoptedAwake = held; held ? awake?.acquire() : awake?.release(); }
  }

  // Each mode plans on its own: lanes and pools in another mode keep their tickets but get no slot.
  // A plan-only lane records each pick once and starts nothing, so it takes no slot from a live lane.
  function inMode(m) {
    const L = layoutOf(lanes, slots, pools);
    const only = xs => xs.map(l => (modeOf(l) === m ? l : { ...l, slots: 0 }));
    return { ...L, lanes: only(L.lanes), pools: only(L.pools) };
  }

  // After any change (a ticket, an order, a lane, the slots) only the builds a fresh plan picks keep running:
  // every other build stops at once and goes back to ready. A build the tracker stopped stays stopped.
  // A waiting run is left alone: it holds no slot and its pull request may still merge.
  // Why the disk holds new runs, or null when it has room.
  function roomOnDisk() {
    let free;
    try { free = disk(); } catch (e) { return `the disk could not be read: ${e.message ?? e}`; }
    return free < minFreeGb * 2 ** 30 ? `low disk: ${(free / 2 ** 30).toFixed(1)} GB free` : null;
  }

  function withdraw() {
    const keep = new Set(ideal(db, inMode('live')).map(p => p.ticket.id));
    const checking = new Set(db.raw.prepare(`SELECT DISTINCT run FROM steps WHERE state='waiting'`).all().map(x => x.run));
    for (const r of db.runs(`state IN ('running','interrupted')`)) {
      const t = db.ticket(r.ticket);
      if (!t || checking.has(r.id) || t.stage === 'done' || keep.has(t.id)) continue;
      const byTracker = t.intent === 'cancelled';
      // The reason is a field of the run, written with the move, so a crash cannot leave one without the other.
      if (!db.moveRun(r.id, ['running', 'interrupted'], 'cancelling', byTracker ? {} : { reason: 'withdrawn' })) continue;
      if (!byTracker) db.addEntry({ ticket: t.id, kind: 'withdrawn', body: { run: r.id }, key: `withdrawn:${r.id}` });
      log(`${t.id} withdrawn: ${byTracker ? 'the tracker stopped it' : 'other work ranks ahead of it now'}`);
    }
    // A withdrawn build is ready again as soon as its run has ended: the derived stage counts a withdrawn run as no stop.
  }

  // Paused (config paused): every running session ends, its ticket ready again once the pause lifts (a withdrawn run
  // is no stop), and every armed merge is disarmed so nothing lands. The arm step then reads MERGE_LATER, so the
  // merged wait arms it again when the run resumes.
  async function hold() {
    for (const r of db.runs(`state IN ('running','interrupted')`)) {
      if (!db.moveRun(r.id, ['running', 'interrupted'], 'cancelling', { reason: 'withdrawn' })) continue;
      db.addEntry({ ticket: r.ticket, kind: 'withdrawn', body: { run: r.id, paused: true }, key: `withdrawn:${r.id}` });
      log(`${r.ticket} withdrawn: paused`);
    }
    const armed = db.raw.prepare(`SELECT s.run, s.id FROM steps s JOIN runs r ON r.id=s.run WHERE r.state='waiting' AND s.output='"armed"'`).all();
    for (const { run, id } of armed) {
      const ticket = db.ticket(db.run(run).ticket);
      const pr = db.raw.prepare(`SELECT output FROM steps WHERE run=? AND output LIKE '%/pull/%'`).all(run).map(x => JSON.parse(x.output)).join(' ').match(/\/pull\/(\d+)/);
      try {
        if (pr) await (adapters.githubFor?.(ticket) ?? adapters.github)?.disarmMerge?.(Number(pr[1]));
        db.setStep(run, id, 'done', MERGE_LATER);
        log(`${ticket.id} merge disarmed: paused`);
      } catch (e) { log(`${ticket.id} merge not disarmed: ${e.message ?? e}`); }
    }
  }

  // Cancels: stop the job if it runs here; end the run if no job holds it any more.
  function endCancels() {
    for (const r of db.runs(`state='cancelling'`)) {
      const h = live.get(r.id);
      // The job gets SIGTERM at the first sight of the cancel and stops its step records cleanly (its own poll
      // also kills its agents); one that has not stopped after 15 s is killed.
      if (h?.child) {
        if (!h.cancelAt) { h.cancelAt = Date.now(); signal(h.child, 'SIGTERM', false); }
        else if (Date.now() - h.cancelAt > 15_000) signal(h.child, 'SIGKILL', true);
      }
      else if (!h && (r.claim_until ?? 0) < db.now()) settleCancel(r);
    }
  }

  async function tick() {
    if (paused) { await hold(); endCancels(); await sweep(); return 0; }
    // One event that throws (an agent that is down, a payload the schema refuses) must not stop the tick,
    // or it is retried first on every tick and nothing else ever runs. It is recorded and marked handled.
    const failed = (ev, e) => {
      log(`event ${ev.key} failed: ${e.message ?? e}`);
      const p = ev.payload ?? {};
      if (ev.ticket && db.ticket(ev.ticket))
        db.addEntry(ev.type === 'note'
          ? { ticket: ev.ticket, kind: 'note', body: { text: p.text, read: null }, key: `n:${ev.ticket}:${ev.key}` }
          : { ticket: ev.ticket, kind: 'finding', body: { error: `event ${ev.type} failed: ${e.message ?? e}` }, key: `ev:${ev.key}` });
    };
    for (const ev of db.pendingEvents()) {
      if (chores.has(ev.key)) continue;
      let reading;
      try { reading = handle(ev); } catch (e) { failed(ev, e); }
      if (!reading) { db.markHandled(ev.key); continue; }
      // Reading a note (and writing a reply) calls an agent: it runs beside the tick, and the note is handled once
      // it is read; then the controller wakes, as an answer may resume a run. An engine that stops first reads it
      // again on its next start.
      chores.set(ev.key, reading.catch(e => failed(ev, e)).finally(() => { db.markHandled(ev.key); chores.delete(ev.key); db.wake(); }));
    }
    holdAdopted();
    withdraw();
    // A run left waiting on a ticket the tracker stopped or closed is cancelled: no job holds it, so it ends now,
    // and a later reopen finds no waiting run in its way.
    for (const r of db.runs(`state='waiting'`)) {
      const t = db.ticket(r.ticket);
      if (!['cancelled', 'closed'].includes(t?.intent) || !db.moveRun(r.id, ['waiting'], 'cancelled')) continue;
      log(`${r.ticket} waiting run ${r.id} cancelled: the tracker ${t.intent === 'closed' ? 'closed' : 'stopped'} the ticket`);
    }
    endCancels();
    // A question whose tracker post failed is posted again, paused or not: the owner still has to see it.
    await repost(db, adapters);
    if (stopping || db.now() < pausedUntil) return 0;
    let started = 0;
    // A run whose job died, or that a shutdown stopped between steps, resumes under the same id.
    // The claim is compare-and-set, so of two controllers only one takes a run.
    for (const r of db.runs(`state='interrupted' OR (state='running' AND claim_until < ?)`, db.now())) {
      if (live.has(r.id)) continue;
      const took = r.state === 'interrupted'
        ? db.moveRun(r.id, ['interrupted'], 'running', { claimUntil: db.now() + ttl, owner })
        : db.claim(r.id, { owner, ttl });
      if (!took) continue;
      // A shutdown stopped this run on purpose (a restart, an update): its cut-off step is not counted as a crash.
      if (r.state === 'interrupted') db.raw.prepare(`UPDATE steps SET state='interrupted' WHERE run=? AND state='running'`).run(r.id);
      db.refreshStage(r.ticket);
      launch(r.id); started++;
    }
    // A waiting run resumes only when what it waits for came: its retry time, an answer on its ticket, or an
    // event its wait names (a merged pull request, a finished check) on its ticket since it last checked. A wait no
    // event woke is checked again after `recheck`. Its finished steps are skipped.
    for (const r of db.runs(`state='waiting'`)) {
      if (openQuestion(db, r.ticket)) continue;
      const held = db.raw.prepare(`SELECT output, at FROM steps WHERE run=? AND state='waiting'`).get(r.id);
      const out = held?.output ? JSON.parse(held.output) ?? {} : {};
      const since = (sql, ...a) => !!db.raw.prepare(sql).get(r.ticket, held.at, ...a);
      const due = !held || (out.retryAt ? db.now() >= out.retryAt : db.now() - held.at >= recheck
        || since(`SELECT 1 FROM entries WHERE ticket=? AND at>=? AND kind='answer'`)
        || (out.wake && since(`SELECT 1 FROM events WHERE ticket=? AND at>=? AND type IN (SELECT value FROM json_each(?))`, JSON.stringify(out.wake))));
      if (!due) continue;
      if (!db.moveRun(r.id, ['waiting'], 'running', { claimUntil: db.now() + ttl, owner, keepStage: true })) continue;
      // The ticket keeps its stage while a wait is checked; the runner marks it running when real work starts again.
      launch(r.id); started++;
    }
    // A busy machine (CPU or memory, from the platform adapter's guard) starts no new slots this tick.
    const load = guard ? await guard() : null;
    if (load?.busy) log(`busy, no new slots: ${load.reason}`);
    // A new run needs room on the disk for its worktree (minFreeGb, default 5). A disk that could not be read is not
    // a low disk: it holds new runs for this pass under its own reason, and is read again on the next.
    const room = load?.busy ? null : roomOnDisk();
    if (room) log(`${room}, no new slots`);
    for (const { ticket, lane } of plan(db, inMode('plan-only')))
      db.addEntry({ ticket: ticket.id, kind: 'plan', body: { lane, job: ticket.job, rank: ticket.rank }, key: `plan:${lane}:${ticket.id}` });
    for (const { ticket, lane } of load?.busy || room ? [] : plan(db, inMode('live'))) {
      const runId = `${ticket.id}#${db.now()}-${++seq}`;
      // One transaction: the run starts, a paused run of this ticket ends as superseded (it never resumes now),
      // and the ticket takes its lane.
      const began = db.tx(() => {
        if (!db.startRun({ id: runId, ticket: ticket.id, job: ticket.job, lane, ttl, owner })) return false;
        for (const p of db.runs(`ticket=? AND state='paused'`, ticket.id)) db.moveRun(p.id, ['paused'], 'superseded');
        db.upsertTicket({ ...db.ticket(ticket.id), lane });
        return true;
      });
      if (!began) continue;
      launch(runId); started++;
    }
    await sweep();
    return started;
  }

  // Wait until every job started so far, and every note being read, has ended.
  async function settle() {
    while (live.size || chores.size) await Promise.all([...live.values()].map(h => h.done).concat([...chores.values()]));
  }

  // Start no new job. Running steps get `grace` ms to finish; the run then stops before its next step and
  // is kept for resume. A job still running after the grace is killed; its run resumes at that step.
  async function shutdown({ grace = policy.grace ?? 30_000 } = {}) {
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

  return { tick, configure, settle, shutdown, handoff, live: () => [...live.keys()] };
}
