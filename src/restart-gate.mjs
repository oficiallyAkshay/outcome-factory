// The restart rule (OSS-4689): a ticket starts the same job again only when something changed since its last run ended.
// The planner and the card both read it through holdReason (src/router.mjs). The rule is general: it names no single loop.
//
// A start is allowed by one of these, and the start writes which (db.startRun `allowed`):
//   first      no earlier run of the job, or the last run has no record (before this rule)
//   new job    a run of another job came first; a different job is a new start
//   a          the inputs differ (src/inputs.mjs): a person or an outside event changed them
//   b          what the run waited for ended: a ticket it waited on closed after the run ended
//   c          what stopped the run from outside cleared: order, heat, a hold, a restart, a crash, a time limit
//   d, e       a retry time came, a new release came: both resume the waiting run under its own id, which is no new start
//   f          the owner answered, chose Try again, restarted or reopened the ticket (a run that ended keep_open reopened nothing: only his input counts)
//   g          the look at a finished proof line that is not met is due (src/gap-lines.mjs): only the clock moved
// Only a run the engine withdrew, or a review that ended keep_open, is judged: any other end (a crash, a time limit, an unreachable machine, a finished run) clears at once.
// Proof checks, watcher looks, reports and filing runs run on their own clocks and are never judged.
import { inputsOf, partsOf, ownerInputAfter } from './inputs.mjs';

import { OPEN_RUN, ENDED_RUN, CLOSED_STAGE } from './stage.mjs';
import { gapLines } from './gap-lines.mjs';
import { lineReviewKey } from './job-kinds.mjs';
export { OPEN_RUN };
export const THIS_MACHINE = 'this machine'; // the name a heat stop gives the machine the engine runs on (src/controller.mjs)
export const RUNBOOK = 'runbook-hash:'; // db.kv key: the hash of a job's runbook as the engine runs it now (src/controller.mjs writes it)

const ok = rule => ({ ok: true, rule });
const closedAfter = (db, id, at) => {
  const t = db.ticket(id);
  if (!t || !CLOSED_STAGE.includes(t.stage)) return false;
  const said = db.entries(id, 'stage').filter(e => CLOSED_STAGE.includes(e.body?.stage)).at(-1);
  // A fault fix holds past its close, until the running engine holds it (src/fault-watch.mjs): that time ends the wait too.
  return (said?.at ?? t.updated ?? 0) > at || db.entries(id, 'note').some(e => e.at > at && e.key?.startsWith('faultheld:'));
};

// Why the ticket may or may not start now. { ok: true, rule } or { ok: false, cause, run } (the run whose end nothing has changed).
// cap: the slot count of the ticket's lane now; placed: the start plan places the ticket (an order stop clears only then).
// elsewhere(on): may the ticket start now on a machine that heat did not stop it on (a free slot there)? The plan and the start give it from their own placing.
// holding: the ids of the runs that hold a slot in the start plan (the plan passes them); a run named by an order stop that holds none now (it waits, or only re-checks a wait) no longer holds the ticket back.
export function restartCheck(db, t, { side = [], cap = null, placed = false, holding = null, elsewhere = null, hashes = null } = {}) {
  if (!t.job || side.includes(t.job)) return ok('first');
  const runs = db.runsOf(t.id);
  if (runs.some(r => OPEN_RUN.includes(r.state))) return ok('first'); // a run goes on under its own id: no new start
  const same = runs.filter(r => r.job === t.job);
  if (!same.length) return ok(runs.length ? 'new job' : 'first');
  const last = same.filter(r => ENDED_RUN.includes(r.state)).at(-1);
  if (!last || last.inputs == null) return ok('first');
  // a review that filed work or asked: the ticket stayed open, so nothing reopened it. A watched outcome (its own clock and wake events, src/watch.mjs watchHold)
  // and a review that went stale (src/router.mjs staleLeft) start again by their own rule, so they are never held here.
  const kept = last.state === 'done' && last.end_reason === 'keep_open' && !db.lines(t.id).some(l => l.state === 'wait') && !db.entries(t.id, 'note').some(e => e.key === `stale:${last.id}`);
  if (last.state === 'done' && !kept) return ok(last.end_reason === 'keep_open' ? 'd' : 'f'); // a ticket that finished and starts again was reopened; a kept-open review that starts by its own clock or stale note was reopened by nobody
  if (!kept && (last.end_reason !== 'withdrawn' || !last.withdrawn_by)) return ok('c'); // a restart, a crash, a time limit, an unreachable machine
  let now;
  try { now = inputsOf(db, t.id, { runbook: (hashes ? hashes.get(`${RUNBOOK}${t.job}`) : db.kv(`${RUNBOOK}${t.job}`)) ?? last.runbook_hash }); }
  catch { return ok('first'); } // a hash that cannot be computed holds nothing (db.noteEnd raised the alarm)
  const was = partsOf(last.inputs), is = partsOf(now);
  if (was.owner !== is.owner && ownerInputAfter(db, t.id, last.ended ?? 0)) return ok('f'); // his words, or a reopen, after the run ended: a line the run or the engine wrote never counts
  if (was.core !== is.core) return ok('a');
  const stop = db.entries(t.id, 'stopped').find(e => e.body.run === last.id)?.body ?? null;
  const by = kept ? 'kept' : last.withdrawn_by;
  const hold = (cause, quiet = false, on = []) => ({ ok: false, cause, run: last.id, quiet, on }); // on: the tickets it still waits for
  if (by === 'waits' || by === 'fix') {
    const named = stop?.on?.length ? stop.on : (db.runSteps(last.id).flatMap(s => s.output?.waitsOn ?? []));
    if (named.length && named.every(id => closedAfter(db, id, last.started))) return ok('b'); // closed after the run began: a close while the run was still going counts, or the ticket waits for ever on what already ended
    // A wait for a ticket that is still open names what it waits for: a wait, never a fault. Only a wait on tickets that were already closed is one.
    const open = named.filter(id => { const w = db.ticket(id); return w && !CLOSED_STAGE.includes(w.stage); });
    return hold(`it waited for ${named.join(', ') || 'a ticket'}, and nothing it waited for ended after that run`, open.length > 0, open);
  }
  if (by === 'order') {
    if (!stop) return ok('c');
    const open = (stop.on ?? []).filter(id => OPEN_RUN.includes(db.run(id)?.state) && (!placed || !holding || holding.has(id)));
    if (placed && (!open.length || open.length <(stop.on ?? []).length || (cap != null && stop.slots != null && cap > stop.slots) || (t.rank ?? 0) !== (stop.rank ?? t.rank ?? 0) || (t.priority ?? 0) !== (stop.priority ?? t.priority ?? 0))) return ok('c');
    return hold(`its last run was stopped for order, and ${open.length} run${open.length === 1 ? '' : 's'} still hold the ${stop.slots ?? 'same'} slot${stop.slots === 1 ? '' : 's'} it could use`, true); // it says what it waits for: a wait, never a fault
  }
  if (by === 'kept') {
    if (gapLines(db, t).length) return ok('g');
    // A kept-open review that filed work or has blockers waits for those tickets: while one is open it is a wait, never a fault; when all closed after the run began it starts again (b).
    const named = [...new Set([...(t.blockers ?? []), ...db.children(t.id).map(c => c.id)])];
    const open = named.filter(id => { const w = db.ticket(id); return w && !CLOSED_STAGE.includes(w.stage); });
    if (open.length) return hold(`its last run kept the ticket open, and it waits for ${open.join(', ')}`, true, open);
    if (named.length && named.every(id => closedAfter(db, id, last.started))) return ok('b');
    // A line review takes no place of the whole review: when a ticket closed or the last line was met while it ran, its own record already
    // holds that change, so the whole review starts here. That one leaves no line review note, so this never repeats.
    if (db.entries(t.id, 'note').some(e => e.key === lineReviewKey(last.id)) && (named.some(id => closedAfter(db, id, last.started)) || db.lines(t.id).every(l => l.settled || l.state === 'met'))) return ok('d');
    return hold('its last run kept the ticket open, and no person or outside event changed anything since it ended');
  }
  if (by === 'heat') {
    const heat = db.heat();
    const on = stop?.on ?? [];
    if (!heat || stop?.cap == null || heat.total > stop.cap) return ok('c');
    if (on.length && heat.machines && !on.some(n => heat.machines.includes(n))) return ok('c'); // the machine that stopped it is cool now
    if (elsewhere?.(on)) return ok('c'); // a machine that is not hot has a free slot for it: it never waits for the hot one to cool
    return hold(`its last run was stopped for heat (${on.join(', ')}), and that machine is still hot`, true);
  }
  return ok('c'); // a pause, a stop sign, a blocker or another hold: the hold is gone, or holdReason would have named it first
}

// holdReason's part: the hold, or null. A ticket with a run open, or a side job, is never held here.
export function restartHold(db, t, o = {}) {
  const g = restartCheck(db, t, o);
  return g.ok ? null : { text: `held: nothing changed since its last run ended (${g.cause})`, cause: g.cause, run: g.run, quiet: g.quiet, ...(g.on?.length && { on: g.on }) };
}

// When (b) to (f) first became true for a ticket the start plan has not placed yet: one record for each run it follows
// (`cleared:<ticket>` = { run, rule, at }), so the check can tell a ticket that should have started.
export const CLEARED = 'cleared:';
export const DROPPED = 'cleared-dropped:'; // the reason an entry above was cleared: { run, rule, why, at }
export function noteClears(db, side = []) {
  const now = db.now(), had = db.recordedTickets(false);
  // The marks of every ticket in one read, not one read of the intake table for each ticket (about 2,800 in a pass on the live board).
  const marks = db.kvPrefixed(CLEARED), hashes = db.kvPrefixed(RUNBOOK);
  for (const t of db.tickets()) {
    if (!had.has(t.id)) continue;
    if (!['new', 'ready'].includes(t.stage) || (t.intent ?? 'open') !== 'open') continue;
    const last = db.recordOf(t.id, t.job);
    if (!last) continue;
    const prior = marks.get(`${CLEARED}${t.id}`) ?? null;
    let g; try { g = restartCheck(db, t, { side, hashes }); } catch { continue; }
    const clear = g.ok && /^[bcf]$/.test(g.rule);
    if (prior && JSON.parse(prior).run === last.id) {
      if (!clear) { db.kvDelete(`${CLEARED}${t.id}`); db.kvJson(`${DROPPED}${t.id}`, { run: last.id, rule: JSON.parse(prior).rule, why: g.ok ? `rule ${g.rule} is no cause` : g.cause, at: now }); } // the entry is cleared and says why
      continue;
    } // a cause the rule no longer bears out is no cause: its entry would count the ticket as overdue for ever
    if (clear) db.kvJson(`${CLEARED}${t.id}`, { run: last.id, rule: g.rule, at: now });
  }
}

// Why the engine ended a run, as the run's `stopped` entry (schemas/entry.json): what must clear before the ticket starts again.
export const recordStop = (db, r, reason, on, extra = {}) => db.addEntry({ ticket: r.ticket, kind: 'stopped', key: `stopped:${r.id}`, body: { run: r.id, reason, on, ...extra } });
