// The cell records the adapters read and write: all kv rows, so an adapter needs no part of the scheduler. src/place.mjs places
// runs on top of these.
import { NO_ROOM, resetOf, PLACE, DOWN, DOWN_WHY, HERE, FAILS, FAILS_IN_ROW, STAYS, STAYWHY, BOUND, REWRITE_WHY } from './remote.mjs';
import { CELL, LIMIT, LOST, SLOT, JOB, NOROOM, NOROOM_RECHECK_MS } from '../../src/burst.mjs';
import { fault, healed } from '../../src/engine-alarm.mjs';

export const placeOf = (db, id) => db.kv(`${PLACE}${id}`);
// Is the run placed on the other machine or a burst cell now? A run that stays here (STAYS) is not.
export const isAway = (db, id) => { const at = placeOf(db, id); return at !== null && at !== STAYS; };

// The run leaves the other machine or its burst cell: it holds no place there, and its end is no end on a burst cell (src/burst.mjs).
export function leaveFar(db, runId) {
  db.kvDelete(`${PLACE}${runId}`);
  db.kvDelete(`${SLOT}${runId}`);
}

// The run's steps from now on run on this machine, in a local cell, and no fault of a job there places it away again: a step
// that rewrites its branch (a rebase on main, one commit on top of main) needs a force push, and the job service on the other
// machine refuses every one by design. A run that was never placed away keeps no record: it is local as it is.
//
// The move takes no local cell by itself: the run holds the mark MOVED until the controller admits it (src/place.mjs goOn, which asks
// roomHere as it does for a run that resumes). The runner makes a run with the mark wait before its next agent step, so it gives its
// cell back and the card says what it waits for (live, 2026-12-25: three runs moved to a Mac in one second with 1 local slot and 5 jobs).
export const MOVED = 'cell:moved:'; // cell:moved:<run id> = when the run moved to this machine and has not been given a local cell
export const movedHere = (db, runId) => db.kv(`${MOVED}${runId}`) !== null;
// why: the true reason, kept for the card (src/router.mjs slotWhy); none given keeps the one an earlier mark of the run holds.
// bound: no other machine can go on with the run either, so it is not placed away again while no local slot is free: it waits for one.
export function stayHere(db, runId, why = null, { bound = false } = {}) {
  if (!isAway(db, runId)) return false;
  if (bound) db.kv(`${BOUND}${runId}`, '1');
  leaveFar(db, runId);
  db.kv(`${PLACE}${runId}`, STAYS);
  if (why) db.kv(`${STAYWHY}${runId}`, String(why).slice(0, 500));
  db.kv(`${MOVED}${runId}`, db.now());
  return true;
}

// A step placed on the other machine or a Railway cell finds, before it starts, that it must run here (rule files, saved notes, a
// branch or an archived repository that cannot go there). It gives up its place, and the error it returns sends the run to wait: the
// run goes on by the check any run has for a local slot (src/place.mjs roomHere), so it starts here only while one is free, and
// waits in this machine's line with the reason on its card while none is. The error charges no try and no fault (lacks, retryAt).
// null: the run held no place away, so it is local as it is and the step goes on.
export function stayLocal(db, runId, why) {
  if (!stayHere(db, runId, why)) return null;
  return Object.assign(new Error(`this step must run on this machine (${String(why).slice(0, 300)}), so it waits for a free local slot`), { kind: 'transient', remote: true, lacks: true, retryAt: db.now() });
}

// Did git refuse the push as a non-fast-forward (a rewritten branch, or one that moved)? Only that refusal counts as a rewrite. A
// push check (a hook: "prepush: N fault(s)") refuses a branch that did not move either, and that is no rewrite.
export const nonFastForward = text => /non-fast-forward|fetch first|tip of your current branch is behind/i.test(String(text ?? ''));
// The faults a push check gave in a refused push's text: its own lines from the first "prepush:" line (else from the first hook or
// rejection line), without git's progress and hint lines, at most 1200 characters.
export function pushCheckFaults(text) {
  const lines = String(text ?? '').split('\n').map(l => l.replace(/^remote:\s?/, '').trimEnd()).filter(l => l.trim() && !/^(hint:|To |Everything up-to-date)/.test(l));
  let from = lines.findIndex(l => /prepush:/i.test(l));
  if (from < 0) from = lines.findIndex(l => /hook|rejected|refused|declined/i.test(l));
  return lines.slice(Math.max(from, 0)).join('\n').slice(0, 1200);
}
export const PUSHFAULTS = 'pushfaults:'; // pushfaults:<ticket id> = the faults the push check gave; the next try's brief holds them

// Once at the update: a run kept here because a push check's refusal was read as a rewritten branch goes back to its place rule.
const WRONG_STAYS = 'fixed:pushcheck-stays';
export function dropWrongStays(db) {
  if (db.kv(WRONG_STAYS) !== null) return 0;
  let n = 0;
  for (const a of db.alarms()) {
    if (!a.ticket || !/the job rewrote the branch/.test(a.text) || nonFastForward(a.text.split('The next try runs on this machine.')[1])) continue;
    for (const r of db.runsOf(a.ticket)) if (db.kv(`${PLACE}${r.id}`) === STAYS) { db.kvDelete(`${PLACE}${r.id}`); n++; }
  }
  db.kv(WRONG_STAYS, String(db.now()));
  return n;
}

// Once at the update: a run kept here only because a left-over file (a picture, a cache) or long notes could not go to the other
// machine goes back to its place rule. The notes of its stay hold only those reasons; any other stay (a rewritten branch, a screen
// stop, a limit) has its own note or mark and stays.
const LEFTOVER_STAYS = 'fixed:leftover-stays-2';
const LEFTOVER = /is kept outside the commit and is no note|saved note .* cannot be read here|is not text, so it cannot go to the other machine|saved notes are \d+ bytes( \(\d+ compressed\))?, over the/;
// rewriteDue: src/rewrite-due.mjs, passed in because an adapter imports only leaves.
export function dropLeftoverStays(db, rewriteDue) {
  if (db.kv(LEFTOVER_STAYS) !== null) return 0;
  let n = 0;
  for (const key of db.kvKeys(PLACE)) {
    if (db.kv(key) !== STAYS) continue;
    const run = key.slice(PLACE.length), ticket = db.run(run)?.ticket;
    if (!ticket || db.kv(`${HERE}${ticket}`) !== null || rewriteDue(db, ticket)) continue;
    const notes = db.entries(ticket, 'note').filter(e => String(e.key).startsWith(`stays-here:${run}:`));
    if (!notes.length || !notes.every(e => LEFTOVER.test(String(e.body?.text ?? '')))) continue;
    db.kvDelete(key); n++;
  }
  db.kv(LEFTOVER_STAYS, String(db.now()));
  return n;
}

// Once at the update: a run kept here only because an old conflict text told its build to rebase (a rewrite of the branch) goes back to
// its place rule. Its waiting instruction now reads as a merge of main (src/error-kind.mjs oldConflict), so rewriteDue no longer holds
// it, but the stay mark it took stayed. A run whose ticket still has a real rewrite (a commit the outbound screen refused) stays.
const OLD_CONFLICT_STAYS = 'fixed:old-conflict-stays';
export function dropOldConflictStays(db, rewriteDue) {
  if (db.kv(OLD_CONFLICT_STAYS) !== null) return 0;
  let n = 0;
  for (const key of db.kvKeys(PLACE)) {
    if (db.kv(key) !== STAYS) continue;
    const run = key.slice(PLACE.length), ticket = db.run(run)?.ticket;
    if (!ticket || db.kv(`${HERE}${ticket}`) !== null || rewriteDue(db, ticket) || db.kv(`${STAYWHY}${run}`) !== REWRITE_WHY) continue;
    db.kvDelete(key); n++;
  }
  db.kv(OLD_CONFLICT_STAYS, String(db.now()));
  return n;
}

// The counts in the slot count table (src/slot-counts.mjs), else the settings: remoteSlots.slots and burst.cells. Read on
// every placement, so a change applies with no restart; a lower limit starts nothing new and lets running work finish.
export const limitOf = (db, kind, fallback) => {
  const v = db.slotCount?.(kind === 'remote' ? 'other-mac' : 'railway') ?? db.kv(`${LIMIT}${kind}`); // the slot count table; a row of an earlier version until the first start folds it in
  return v === null ? fallback : Number(v);
};

// The burst cells (adapters/agent/railway.mjs) the engine knows, each { id, state, url, startedAt, upAt, idleSince, run }.
export const burstCells = db => db.kvKeys(CELL).map(k => { try { return JSON.parse(db.kv(k)); } catch { return null; } }).filter(Boolean);

// A job sent to a burst cell is open there until its call ends with the job over (an answer, or a fault the job runner gave back).
// The job runner's cancel reaches only the production host, never a cell: a job stopped here (a cancelled run, a step past its
// limit) or one whose job process was killed keeps running on its cell, and the cell takes no other job (live, 2026-12-22: the next
// job there was refused "at capacity", read as a cell that did not take the job). So such a cell takes no new run (src/place.mjs
// freeCell) and stops on the next tick (adapters/agent/railway.mjs): Railway's removal ends the job. A new cell starts on demand.
const cellAt = (db, runId) => { const at = String(placeOf(db, runId) ?? ''); return at.startsWith('burst:') ? at.slice('burst:'.length) : null; };
// A job that ended closes the mark of every cell it holds, by the run and not by its place: a run that lost its place while its job
// ran (it stays here now, or was placed again) left the mark open, and the free cell stopped as busy for good.
export function cellJob(db, runId, open) {
  if (!open) { for (const key of db.kvKeys(JOB)) if (db.kv(key) === runId) db.kvDelete(key); return; }
  const id = cellAt(db, runId);
  if (id !== null) db.kv(`${JOB}${id}`, runId);
}
// cellsave:<cell id> = { until }: the job of a stopped step may still hold edits no commit holds on that cell. The cell is not removed
// until its cancel is answered (the job service saves the edits then) or the job's limit and REMOTE_GRACE have passed (railway.mjs sweep).
export const CELLSAVE = 'cellsave:';
export const cellSaving = (db, cellId) => { try { return Number(JSON.parse(db.kv(`${CELLSAVE}${cellId}`) ?? 'null')?.until) > db.now(); } catch { return false; } };
// The step's job was stopped here while it ran on its cell: the cell is not used again, and the run is placed again.
export function cellStopped(db, runId, why) {
  const id = cellAt(db, runId);
  if (id === null) return false;
  const c = burstCells(db).find(x => x.id === id);
  leaveFar(db, runId);
  if (c) db.kv(`${CELL}${c.id}`, JSON.stringify({ ...c, state: 'dead', run: null, why }));
  return true;
}
// The keys of the runs placed on a burst cell, from one read of every place.
const placedOn = (db, cellId) => [...db.kvPrefixed(PLACE)].filter(([, at]) => at === `burst:${cellId}`).map(([k]) => k).sort();
// The runs that wait for their own background work on a cell (the step's look says `background`, src/runner.mjs lookLater) and whose
// look is not yet due: the cell holds that work, so it is not stopped by the idle rule, not given to another run, and counts as in
// use. The wait is at most 2 hours (src/look-again.mjs BACKGROUND_MAX_MS). Each is { run, step, look, at }.
export function backgroundOn(db, cellId) {
  const out = [];
  for (const key of placedOn(db, cellId)) {
    const id = key.slice(PLACE.length);
    if (db.run(id)?.state !== 'waiting') continue;
    const s = db.runSteps(id).findLast(x => x.state === 'waiting' && x.output?.look?.background);
    const at = s?.output?.until?.at;
    if (s && !s.output.look.lost && Number(at) > db.now()) out.push({ run: id, step: s.id, look: s.output.look, at });
  }
  return out;
}
// The machine of a run that waits for its background work is lost: its work ended, so the run is resumed now, not at the look, and the
// prompt says so (src/look-again.mjs lookCame). False for a run with no such wait.
export function backgroundLost(db, runId) {
  const s = db.runSteps(runId).findLast(x => x.state === 'waiting' && x.output?.look?.background && !x.output.look.lost);
  if (!s || db.run(runId)?.state !== 'waiting') return false;
  db.setStep(runId, s.id, 'waiting', { ...s.output, look: { ...s.output.look, lost: true }, until: { kind: 'time', at: db.now() } });
  return true;
}

// Is the cell's job still open with no running run to wait for it? Then the cell is busy for good.
export const jobLeft = (db, id, holder) => { const r = db.kv(`${JOB}${id}`); return r !== null && r !== holder; };

// Has the run's burst cell gone from under it? A run that waits keeps its place `burst:<cell>`, but holds no cell meanwhile: the
// cell can stop while idle or be taken by another run (src/place.mjs takeCell). True when the cell is no longer up with an address,
// another run holds it (its record, an open job of another run, or another running run placed there), else false. A run on no
// burst cell is never gone.
export function cellGone(db, runId) {
  const id = cellAt(db, runId);
  if (id === null) return false;
  const c = burstCells(db).find(x => x.id === id);
  if (!c || c.state !== 'up' || !c.url) { backgroundLost(db, runId); return true; }
  if (backgroundOn(db, id).some(b => b.run !== runId)) return true;
  if (c.run) return c.run !== runId;
  if (jobLeft(db, id, runId)) return true;
  return placedOn(db, id).some(k => k !== `${PLACE}${runId}` && db.run(k.slice(PLACE.length))?.state === 'running');
}

// A step on the other machine or a burst cell that must go back to the queue, or null when the fault `e` is the step's own: the job
// was not taken (remoteDown), or its burst cell went down while it held the run (LOST, adapters/agent/railway.mjs). The run loses its
// place and is placed again on the next tick (src/controller.mjs). The production host takes no new run for `downSec`; a burst cell
// that did not take the job is not used again.
// A refused call (exit 2, or a job the service rejected) is a fault of the command or of the brief, never a need of the ticket: the same
// call is refused again, so this one run goes on here (bound), its card gives the refusal's own words, and the ticket's next run is
// placed as any other. hereOk: this machine has what the run needs (src/needs.mjs). When it has not, a refused call counts as a try, and
// the step fails with the reason once its tries are used.
export function farLost(db, runId, e, downSec, { hereOk = true } = {}) {
  const at = String(placeOf(db, runId) ?? ''), lost = db.kv(`${LOST}${runId}`);
  if (!e?.remoteDown && lost === null) return null;
  db.kv('sheets:ask', '1'); // a remote step call failed: the machines are asked for their sheets again (src/sheets.mjs)
  // A burst cell that got no address and answers from its own list runs an older job service: the cell is the fault, so it takes no new run
  // and stops once idle (older, behind), and the ticket is placed again (live, 2026-12-23: two tickets kept for one old cell).
  const refused = lost === null && e?.refused, listed = refused && at.startsWith('burst:') && !e.addressed && /repo must be one of/i.test(String(e.refused));
  if (refused && !listed) {
    noteRefusal(db, runId, String(e.refused));
    if (hereOk) stayHere(db, runId, `its job was refused: ${e.refused}`, { bound: true }); else leaveFar(db, runId);
    return Object.assign(new Error(hereOk ? e.message : `the job was refused, and this machine lacks what the ticket needs: ${e.reason ?? e.message}`), { kind: 'transient', remote: true, lacked: { reach: 'ticket', why: String(e.refused).slice(0, 300) }, ...(hereOk && { retryAt: db.now() }) }); // a refusal of the job runner is a lack of the machine, for the ticket (src/tries.mjs)
  }
  leaveFar(db, runId);
  db.kvDelete(`${LOST}${runId}`);
  // The logins have no room: every Railway cell is on hold, not this one (src/burst.mjs noRoomHold). The cell is sound, so it is not
  // marked dead, and no job goes to Railway nor a new cell starts until the hold ends.
  const noRoom = lost === null && at.startsWith('burst:') && (e?.noRoom || NO_ROOM.test(String(e?.reason ?? e?.message ?? ''))) && !e?.refused;
  const oldCell = listed ? burstCells(db).find(x => x.id === at.slice('burst:'.length)) : null;
  if (noRoom) {
    const reset = resetOf(e.reason ?? e.message), now = db.now();
    db.kv(NOROOM, JSON.stringify({ until: reset && reset > now ? reset : now + NOROOM_RECHECK_MS, ...(reset && reset > now && { reset: true }), why: String(e.reason ?? e.message).slice(0, 400) }));
  } else if (oldCell) db.kv(`${CELL}${oldCell.id}`, JSON.stringify({ ...oldCell, run: null, older: true, behind: true }));
  else if (at.startsWith('burst:')) {
    const c = burstCells(db).find(x => x.id === at.slice('burst:'.length));
    if (c) db.kv(`${CELL}${c.id}`, JSON.stringify({ ...c, state: 'dead', run: null, why: 'it did not take the job' }));
  } else if (lost === null) farHold(db, downSec, e.reason ?? e.message, !!e?.noRoom && !e?.refused);
  return Object.assign(new Error(lost !== null ? `the burst cell ${lost} went down while it held the run: ${e?.message ?? 'no words'}` : e.message), { kind: 'transient', remote: true, retryAt: db.now() });
}

// Refusals before any job started, by their words (the branch, the numbers and the ids in them aside): REFUSALS_ALARM tickets refused
// alike within REFUSALS_MS are one fault of the job sender, so they raise one alarm, never one for each ticket. It ends with the first
// job taken once no such row of refusals is left (farWorked).
const REFUSALS = 'refusals', REFUSALS_ALARM = 3, REFUSALS_MS = 30 * 60_000;
const refusalsOf = db => { let all = []; try { all = JSON.parse(db.kv(REFUSALS) ?? '[]'); } catch {} return all.filter(x => db.now() - x.at < REFUSALS_MS); };
const alike = (all, words) => new Set(all.filter(x => x.words === words).map(x => x.ticket)).size;
function noteRefusal(db, runId, text) {
  const words = text.replace(/\S*[\d/]\S*/g, '#').slice(0, 300), all = [...refusalsOf(db), { ticket: db.run(runId)?.ticket ?? runId, words, at: db.now() }].slice(-200);
  db.kv(REFUSALS, JSON.stringify(all));
  if (alike(all, words) >= REFUSALS_ALARM && !db.alarmed('engine:job-refused').count) fault(db, 'job-refused', `the job sender refused the jobs of ${REFUSALS_ALARM} or more tickets with the same words, so they run on this machine: ${text.slice(0, 600)}`);
}

// A hold of the production host keeps its reason line (GET /api/cells remoteDownReason). OUT keeps when the first hold with no
// finished step there since began, and the last hold. A hold that comes while the other machine has taken no job for longer than
// downSec raises one engine alarm with the reason (src/engine-alarm.mjs fault; src/intake.mjs files a fix under filing.alarms.under
// when it keeps coming back): a short outage that ends within downSec raises none, however many runs it held at once. A hold more
// than 2 x downSec after the last one starts a new count: no work went there between them, so nothing says it was out all that time.
// farUp, a finished step there, ends the count and clears the alarm (the cleared alarm is the one line that says it is back).
export const OUT = 'remote:out';
// A host that answers "no lane with room" is up and full, not out (live, 2026-12-24: the alarm stood an hour on logins not read):
// `full` holds it the same way, so runs go here, but starts no outage count and raises no alarm.
function farHold(db, downSec, why, full = false) {
  const now = db.now(), win = downSec * 1000;
  db.kv(DOWN, now + win);
  db.kv(DOWN_WHY, String(why).slice(0, 600));
  if (full) return;
  const was = (() => { try { return JSON.parse(db.kv(OUT) ?? 'null'); } catch { return null; } })();
  const since = was && now - was.last <= 2 * win ? was.since : now;
  db.kv(OUT, JSON.stringify({ since, last: now }));
  const min = Math.round((now - since) / 60_000);
  if (now - since > win && !db.alarmed('engine:remote-down').count) fault(db, 'remote-down', `the other machine has taken no job for ${min} minute${min === 1 ? '' : 's'}: ${String(why).slice(0, 600)}`);
}
export function farUp(db) {
  db.kvDelete(OUT);
  healed(db, 'remote-down');
}

// A job on the other machine that failed (exit 1, no answer): FAILS_IN_ROW of them in a row with the same words is a fault of that
// machine, not of one ticket, so no new run is placed there for `downSec` and new runs still start here, as after a job not taken
// (farLost). The failed run keeps its place and its step is tried again as before. Words are equal apart from the branch and the
// numbers and ids in them. A refused push is its branch's fault, a job stopped at its limit is its step's (the next try of it
// runs here, ./cli.mjs), and a burst cell is not that machine: none of them counts.
// The hold is one of farHold's, with the same alarm: a machine that does not answer at all comes here (the job runner reads a
// connection that timed out as a job that may have started, exit 5), not to farLost.
export const REPLAYED = /an identical request settled/i;
export function farFailed(db, runId, e, downSec, branch = null) {
  if (e?.remote) db.kv('sheets:ask', '1'); // a remote step call failed: the machines are asked for their sheets again (src/sheets.mjs)
  // An answer the job runner gave again from its store (the same request, sent again) says nothing of the machine or the link.
  if (!e?.remote || e.pushRefused || e.limitHit || REPLAYED.test(String(e.message ?? '')) || String(placeOf(db, runId) ?? '').startsWith('burst:')) return;
  const words = (branch ? String(e.message ?? e).split(branch).join('') : String(e.message ?? e)).replace(/\b[0-9a-f]{7,64}\b|\d+/gi, '#').slice(0, 300);
  const was = (() => { try { return JSON.parse(db.kv(FAILS) ?? 'null'); } catch { return null; } })();
  const n = was?.words === words ? was.n + 1 : 1;
  db.kv(FAILS, JSON.stringify({ words, n }));
  // The card shows the first 120 characters of the reason: what the job runner said comes first, without its "[name] " tag, and the
  // count after it (a copy engine with a closed address, 2026-12-22: the engine's own words filled all 120).
  if (n >= FAILS_IN_ROW) farHold(db, downSec, `${String(e.reason ?? e.message ?? e).replace(/^\[[^\]\s]+\] /, '').slice(0, 500)} (${n} jobs in a row failed there with the same words)`);
}

// A job there that answered ends the row of failures.
export const farWorked = (db, runId) => { if (db.kv(REFUSALS) !== null) { const all = refusalsOf(db); if (!all.some(x => alike(all, x.words) >= REFUSALS_ALARM)) { healed(db, 'job-refused'); if (!all.length) db.kvDelete(REFUSALS); } } if (String(placeOf(db, runId) ?? '').startsWith('burst:')) db.kvDelete(NOROOM); else db.kvDelete(FAILS); };
