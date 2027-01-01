// Work that waits while a slot is free: the one alarm for it. A run waits for a slot from the first pass that found none for it
// (src/router.mjs SLOT_WAIT) until it goes on. Past a limit (limits.idleWaitSeconds, 2 minutes by default), while a place that is up
// has a free slot it may take, it is listed. A free slot of the other machine or of Railway counts for every run that has not failed
// there; a free slot of this machine counts only for a run the placement rule gives this machine (adapters/agent/cells.mjs mayHere: it
// failed on every other place the settings hold).
// The tick (src/controller.mjs) raises one alarm when the list holds for two ticks in a row, never in the first 2 minutes after an
// engine start, and clears it when the list is empty. Each raise is logged with its time; `outcome-factory slots check --idle-waits
// [--hours n]` prints how many fall in the window.
import { SLOT_WAIT, resumesIntoWork, readyHold } from './router.mjs';
import { SIDE_JOBS, HERE_JOBS } from './job-kinds.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { mayHere, failedOn } from '../adapters/agent/cells.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { HOSTS, hostOf, wordOf, keptHost, homeKey, isHome } from '../adapters/hosts.mjs';

export const IDLE_ALARM = 'slots:idle-wait';
export const IDLE_LOG = 'idlewait:raises';
export const IDLE_ROWS = 'idlewait:rows'; // each wait beside a free slot, since when (one row for each run or ready ticket)
export const IDLE_WAITS = 'idlewait:waits'; // each wait that passed the limit, logged once
export const IDLE_SEEN = 'idlewait:seen'; // each row already logged, with when it was last seen: a row that drops out and returns is the same wait
export const IDLE_GRACE_MS = 30 * 60_000;
export const IDLE_WAIT_MS = DEFAULT_POLICY.idleWait;
export const IDLE_START_MS = 120_000;
export const IDLE_CLEAR_MS = 300_000; // the list must stay empty this long before the alarm clears: a list that comes and goes between ticks is one fault, not a recovery each time
const KEEP_MS = 30 * 24 * 3600_000, KEEP_ROWS = 1000;
// A run that keeps a place (the other machine, or a Railway cell) goes on there alone (src/place.mjs roomFar, roomHere): a free slot elsewhere is no slot for it.
const KEPT_PLACE = keptHost;

// A wait that ends by itself later, or only by an answer or another ticket, is no wait for a slot.
// An event wait is over only when its event came, an answer came after it began, or its own time passed (the controller's `ended`): a run
// held for a release, a quiet moment or a merge is no run that waits for a slot, whatever old slot mark it keeps.
const due = (u, now, db, r, step) => !u || (u.kind === 'time' ? !(Number(u.at) > now)
  : u.kind === 'event' ? (Number.isFinite(u.at) && u.at <= now) || (Array.isArray(u.events) && u.events.length > 0 && db.eventSeen(r.ticket, u.since ?? step.at, u.events)) || db.entries(r.ticket, 'answer').some(a => a.at >= step.at) : false);

// free: the free slots of each place that is up ({ local, remote, burst }; a place that is down or held gives 0 or is left out).
// hot: heat leaves this machine no free slot, but one proof check or review may start above the heat limit (src/place.mjs aboveCap): a
// run that runs only here counts that as a free slot of this machine; nothing else does.
// remote: the remote slots setting (adapters.agent.remoteSlots), which says the places the rule holds. Returns { runs: [{ run, ticket, since }], places: the places with a
// free slot that a listed run may take, oldestMs }; empty when no run may take a free slot.
export function idleWaits(db, { free = {}, limitMs = IDLE_WAIT_MS, now = db.now(), remote = null, hot = false } = {}) {
  const open = HOSTS.map(h => h.key).filter(k => Number(free[k]) > 0), hotHere = hot && !open.includes(homeKey());
  if (!open.length && !hotHere) return { runs: [], places: [], oldestMs: 0 };
  const runs = [], used = new Set(), held = [];
  for (const r of db.runsIn('waiting')) {
    if (SIDE_JOBS.has(r.job)) continue;
    const since = Number(db.kv(`${SLOT_WAIT}${r.id}`) ?? NaN);
    if (!Number.isFinite(since) || now - since <= limitMs) continue;
    const step = db.waitingStep(r.id);
    if (step && (!resumesIntoWork(db, r, step) || !due(step.output?.until, now, db, r, step))) continue;
    if (!step && db.pr(r.id) !== null) continue; // a pull request is open and no step is held: its next step waits for checks or a merge, not for a slot
    // The work of a run on this machine could not be saved on its branch (src/controller.mjs placedAway): it cannot move to the free slot.
    if (db.alarmed(`handoff:${r.id}`).count) { held.push({ run: r.id, ticket: r.ticket, why: 'its work could not be saved on its branch, so it cannot move to the free slot' }); continue; }
    // A ticket the router holds (a blocker, a stream that is off, a gate) starts nothing, so its old slot mark is no wait for a free slot (src/controller.mjs mayGo).
    // A filing job, a proof check and a waiting run ask no hold of their ticket.
    const hold = r.job === 'filing' || r.job === 'proof-check' || r.job === 'waiting' || !step || !resumesIntoWork(db, r, step) ? null : readyHold(db, db.ticket(r.ticket) ?? { id: r.ticket });
    if (hold) { held.push({ run: r.id, ticket: r.ticket, why: hold.text }); continue; }
    const failed = failedOn(db, r.id), kept = KEPT_PLACE(db.kv(`${PLACE}${r.id}`)), its = (hotHere && HERE_JOBS.has(r.job) ? [homeKey(), ...open] : open).filter(p => kept ? p === kept : (HERE_JOBS.has(r.job) ? isHome(p) : isHome(p) ? mayHere(db, r.id, remote) : !failed.has(hostOf(p).place)));
    if (!its.length) continue;
    its.forEach(p => used.add(p));
    runs.push({ run: r.id, ticket: r.ticket, since, places: its });
  }
  runs.sort((a, b) => a.since - b.since);
  return runs.length ? { runs, ...(held.length && { held }), places: [...open, ...(hotHere ? [homeKey()] : [])].filter(p => used.has(p)), oldestMs: now - runs[0].since, ...(hotHere && used.has(homeKey()) && { hot: true }) } : { runs: [], places: [], oldestMs: 0, held };
}

// A ready ticket's wait began when its last run ended (0: it never ran): the same wait seen again after its free place came and went
// is logged once, however long it lasts. A new wait follows a new run.
const lastEnd = (db, ticket) => db.runsOf(ticket).reduce((m, r) => Math.max(m, Number(r.ended) || 0), 0);

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
export const idleText = ({ runs, places, oldestMs, hot }, free) => `${plural(runs.length, 'run')} wait for a slot while a slot is free, the oldest for ${plural(Math.floor(oldestMs / 60_000), 'minute')}: free slots on ${places.map(p => (isHome(p) && hot && !(free[p] > 0) ? 'this machine 1 above the heat limit' : `${wordOf(p)} ${free[p]}`)).join(', ')}.`;

// The record of each tick: every run that waits for a slot and every ready ticket that waits for its turn, beside a free slot that could
// host its next step, with the time it was first seen so. ready: [{ ticket, places, rule }] from the caller (a ticket in the line whose
// next step a free place can host: a ticket whose stream is full or off, or that waits for a blocker, a merge or an answer, is not given).
// A row that passes the limit is logged once in IDLE_WAITS with its ticket, the free places and the rule that kept it out.
export function recordIdleWaits(db, { free = {}, states = null, ready = [], limitMs = IDLE_WAIT_MS, now = db.now(), remote = null, hot = false, bootAt = null } = {}) {
  const old = db.kvJson(IDLE_ROWS) ?? {}, rows = {}, seen = db.kvJson(IDLE_SEEN) ?? {};
  const add = (key, ticket, run, since, places, rule, cause, line, step = null) => {
    // A counted row that dropped out (its free places changed) and returned within the grace is the same wait, keyed by its first time seen.
    const back = seen[key] && now - seen[key].at < IDLE_GRACE_MS ? seen[key] : null;
    const was = old[key] ?? (back && { since: back.since, counted: true }), began = run ? Number(db.kv(`${SLOT_WAIT}${run}`) ?? NaN) : NaN;
    // A run is logged once for each wait, keyed by the run and the time it began to wait: a row that drops out when the free places
    // change and comes back is the same wait.
    const logged = Number.isFinite(began) && (db.kvJson(IDLE_WAITS) ?? []).some(w => w.run === run && w.began === began);
    rows[key] = { ticket, run, step, since: was?.since ?? since, places, rule, cause, line, counted: (was?.counted ?? false) || logged, ...(Number.isFinite(began) && { began }) };
  };
  const waitingRuns = new Set(db.runsIn('waiting').map(r => r.ticket)); // a ticket with a waiting run is that run's wait, never a second one
  for (const r of idleWaits(db, { free, limitMs: -1, now, remote, hot }).runs)
    add(`run:${r.run}`, r.ticket, r.run, now, r.places, `the run waits for a slot though ${r.places.map(p => wordOf(p)).join(' and ')} could host it`, 'run-waits-for-slot', 'src/idle-wait.mjs idleWaits: a waiting run with a slot mark beside a free place', db.waitingStep(r.run)?.id ?? null);
  for (const t of ready) {
    if (waitingRuns.has(t.ticket) || t.streamFull) continue; // a ticket beyond its stream's slot count waits for its stream, not beside a free slot
    const places = (t.places ?? []).filter(p => Number(free[p]) > 0);
    if (places.length) add(`ticket:${t.ticket}`, t.ticket, null, now, places, t.rule ?? 'the ticket is ready and its turn has not come', t.cause ?? 'ready-not-started', t.line ?? 'src/controller.mjs start pass');
  }
  const passed = [];
  for (const row of Object.values(rows)) if (!row.counted && now - row.since > limitMs) { row.counted = true;
    // A ready ticket (no run) is read here, once it passes the limit, not on each tick: the same stretch since its last run ended is logged once.
    if (!row.run) { row.began = lastEnd(db, row.ticket); if ((db.kvJson(IDLE_WAITS) ?? []).some(w => w.ticket === row.ticket && !w.run && w.began === row.began)) continue; }
    {
    // The record of one counted wait, kept on disk: the ticket, run and step, each place that could host it with its free slots and
    // state at that moment, how long it waited, its cause and the line of code that left it waiting.
    const slots = Object.fromEntries(Object.keys(free).map(p => [p, { free: Number(free[p]) || 0, state: states?.[p] ?? (Number(free[p]) > 0 ? 'free' : 'full'), couldHost: row.places.includes(p) }]));
    passed.push({ ticket: row.ticket, run: row.run, step: row.step ?? null, began: row.began, since: row.since, at: now, waitMs: now - row.since, restarted: Number.isFinite(bootAt) && row.since < bootAt, places: row.places, slots, rule: row.rule, cause: row.cause, line: row.line });
  } }
  if (JSON.stringify(rows) !== JSON.stringify(old)) db.kvJson(IDLE_ROWS, rows);
  const kept = {};
  for (const [k, v] of Object.entries(seen)) if (now - v.at < IDLE_GRACE_MS) kept[k] = v;
  for (const [k, row] of Object.entries(rows)) if (row.counted) kept[k] = { since: row.since, at: now };
  if (JSON.stringify(kept) !== JSON.stringify(seen)) db.kvJson(IDLE_SEEN, kept);
  if (passed.length) db.kvJson(IDLE_WAITS, [...(db.kvJson(IDLE_WAITS) ?? []).filter(w => now - w.at < KEEP_MS), ...passed].slice(-KEEP_ROWS));
  return Object.values(rows);
}

// `slots check --idle-waits`: the waits over the limit logged in the last `hours`: each row, then each cause, then the count.
export const idleWaitLog = (db, { hours = 24, now = db.now() } = {}) => (db.kvJson(IDLE_WAITS) ?? []).filter(w => now - w.at <= hours * 3600_000);
const iso = t => Number.isFinite(Number(t)) && t != null ? new Date(Number(t)).toISOString() : '-';
export const idleWaitLines = (list) => list.map(w => `${w.ticket}${w.run ? ` (run ${w.run})` : ''}: free ${w.places.map(p => wordOf(p)).join(', ')}: ${w.rule}${` | cause ${w.cause ?? NO_CAUSE} | step ${w.step ?? '-'} | began ${iso(w.since ?? w.at)} | counted ${iso(w.at)} | restarted ${w.restarted ? 'yes' : 'no'} | waited ${Math.round((w.waitMs ?? 0) / 1000)}s | slots ${Object.entries(w.slots ?? {}).map(([p, v]) => `${wordOf(p)} ${v.free} ${v.state}${v.couldHost ? ' (could host)' : ''}`).join(', ')} | ${w.line}`}`);
// The counted waits of the window grouped by cause, largest first: a cause of 5 or more is to be fixed.
// A row logged before each wait kept its cause (src/idle-wait.mjs, the record of a counted wait) has none: it reads as this, never as unknown.
const NO_CAUSE = 'logged-before-cause-record';
export const idleWaitCauses = (list) => Object.entries(list.reduce((m, w) => (m[w.cause ?? NO_CAUSE] = (m[w.cause ?? NO_CAUSE] ?? 0) + 1, m), {})).sort((a, b) => b[1] - a[1]);

// One tick's check. state: { bootAt, seen } kept by the caller across ticks (seen: the ticks in a row the list held). Returns the list.
export function watchIdleWaits(db, { states, free, limitMs = IDLE_WAIT_MS, state, now = db.now(), remote = null, ready = [], hot = false }) {
  recordIdleWaits(db, { free, states, ready, limitMs, now, remote, hot, bootAt: state.bootAt ?? null });
  const starting = now - (state.bootAt ?? now) < IDLE_START_MS;
  const got = starting ? { runs: [] } : idleWaits(db, { free, limitMs, now, remote, hot });
  if (!got.runs.length) {
    state.seen = 0;
    if (!db.alarmed(IDLE_ALARM).count) { state.emptySince = null; return got; }
    // An alarm left from before the engine's start is cleared by the restart, not by the cause going away: no recovery (each deploy
    // used to count one, so the alarm pass saw a cause that "keeps coming back").
    if (starting || !state.raised) { db.clearAlarm(IDLE_ALARM, { counted: false }); state.raised = false; state.emptySince = null; return got; }
    // A wait that ends and another that starts a minute later is one fault: clear (a recovery) only after a quiet spell, so the alarm
    // does not raise and recover again and again within minutes.
    state.emptySince ??= now;
    if (now - state.emptySince >= IDLE_CLEAR_MS) { db.clearAlarm(IDLE_ALARM, { counted: true }); state.raised = false; state.emptySince = null; }
    return got;
  }
  state.emptySince = null;
  state.seen = (state.seen ?? 0) + 1;
  if (state.seen < 2) return got;
  if (db.alarmed(IDLE_ALARM).count) return got; // raised once: it stays as it was said until it clears
  db.alarm({ key: IDLE_ALARM, text: idleText(got, free) });
  state.raised = true; // only an alarm this process raised can recover here; one left by an earlier process clears with no recovery
  const log = (db.kvJson(IDLE_LOG) ?? []).filter(t => now - t < KEEP_MS);
  db.kvJson(IDLE_LOG, [...log, now].slice(-KEEP_ROWS));
  return got;
}

// `slots check --idle-waits`: the raises in the last `hours`.
export const idleRaises = (db, { hours = 24, now = db.now() } = {}) => (db.kvJson(IDLE_LOG) ?? []).filter(t => now - t <= hours * 3600_000).length;
