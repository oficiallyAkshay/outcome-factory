// The cell records the adapters read and write: all kv rows, so an adapter needs no part of the scheduler. src/place.mjs places
// runs on top of these.
import { REWRITE_WHY, NO_ROOM, resetOf, PLACE, DOWN, DOWN_WHY, DOWN_FULL, FULL_SEC, AT_CAPACITY, FAILS, FAILS_IN_ROW } from './remote.mjs';
import { CELL, LIMIT, LOST, SLOT, JOB, NOROOM, NOROOM_RECHECK_MS, openBurst } from '../../src/burst.mjs';
import { fault, healed } from '../../src/engine-alarm.mjs';
import { REFUSED, recordRemote } from '../../src/start-check.mjs';
import { farHas } from '../../src/sheets.mjs';
import { THIS_MAC_NEEDS, hasOf } from '../../src/needs.mjs';
import { hostOf, keptHost, homeKey, countOf, farKey, cellsKey, cellIdOf, cellMark } from '../hosts.mjs';

export const placeOf = (db, id) => db.kv(`${PLACE}${id}`);
// Is the run placed on the other machine or a burst cell now? A run on this machine has no place.
export const isAway = (db, id) => placeOf(db, id) !== null;

// The run leaves the other machine or its burst cell: it holds no place there, and its end is no end on a burst cell (src/burst.mjs).
export function leaveFar(db, runId) {
  db.kvDelete(`${PLACE}${runId}`);
  db.kvDelete(`${SLOT}${runId}`);
}

// ---- The one rule of where a run goes (src/place.mjs seats): the first place, in the order of PLACES, that has a free slot and that
// this run has not failed on. This machine comes last: a run takes it only after it failed on both other places, or when the settings
// hold neither. Nothing about what a ticket needs or what a place has is read: a place that cannot do the work fails the run there, and
// the run goes to the next place. A place that is full or down is no failure: the run waits for it.
// failedat:<run id> = [{ at, why }]: the places this run failed on, in order. It dies with the run (src/place.mjs cells). Nothing is
// kept on the ticket, except musthere:<ticket> (a rewritten branch needs this machine: the next run is placed here at once).
export const PLACES = ['cells', 'other', 'here'];
export const PLACE_WORDS = { other: 'the other machine', cells: 'a Railway cell', here: 'this machine' };
export const FAILED_AT = 'failedat:';
// Only a step that says it needs this machine is pinned here. Local pictures and files, a rewritten branch, a push to the branch the brief
// names, a lost run folder and a browser fault are no pin: they are run-local faults or launch faults (runLocalFault, LAUNCH_FAULT), so
// the run is tried again on a remote place first and reaches this machine only after it failed there for good.
const MUST_HERE_RULES = [
  ['needs-this-machine', /needs[- ]this[- ]machine/i],
];
export const needsHere = why => { const t = String(why ?? ''); return MUST_HERE_RULES.find(([, re]) => re.test(t))?.[0] ?? null; };
// A run that fell here holding work no other place can take over: its branch was rewritten (a force push that no job service makes), or a
// job stopped at its limit left the edits it had not committed in this worktree only. The run goes on here and is no skip; the ticket's
// next run is placed as any other (no pin). Read from the reason the run fell with, so a record made before this rule is read the same way.
const HELD_HERE_RULES = [
  ['rewrite-needs-force-push', why => why === REWRITE_WHY],
  ['work-held-here', why => /this worktree holds the commits it made and, (?:with no commit|in the commit it made after them), the edits it had not committed/.test(why)],
];
export const heldHere = why => { const t = String(why ?? ''); return HELD_HERE_RULES.find(([, f]) => f(t))?.[0] ?? null; };
export const MUST_HERE_TTL_MS = 6 * 3_600_000;
export const MUST_HERE = 'musthere:'; // musthere:<ticket id> = { reason, at }: the ticket's branch needs this machine, whatever run is next
// A remote attempt that ended blocked on a need only this machine has (THIS_MAC_NEEDS) that no remote place has pins the step here.
// remote: the settings, so the sheets of the places count too; without it the fixed names are read.
const lackedHere = (db, runId, remote) => {
  const has = remote ? farHas(db, remote) : hasOf();
  for (const f of failedAt(db, runId)) {
    if (f.at === 'here' || !Array.isArray(f.needs)) continue;
    const n = f.needs.find(x => THIS_MAC_NEEDS.includes(x) && !(f.held ?? []).includes(x) && !(has.other ?? []).includes(x) && !(has.cells ?? []).includes(x));
    if (n) return `needs-${n}`;
  }
  return null;
};
export const mustHereOf = (db, runId, remote) => {
  const ticket = runId ? db.run(runId)?.ticket : null;
  const own = failedAt(db, runId).map(f => needsHere(f.why)).find(Boolean) ?? lackedHere(db, runId, remote);
  if (own) return own;
  if (!ticket) return null;
  try { const m = db.kvJson(`${MUST_HERE}${ticket}`); return m && db.now() - m.at < MUST_HERE_TTL_MS ? m.reason : null; } catch { return null; }
};
export const kindOf = at => hostOf(keptHost(at) ?? homeKey())?.place;
export function failedAt(db, runId) {
  if (!runId) return [];
  try { const v = db.kvJson(`${FAILED_AT}${runId}`); return Array.isArray(v) ? v : []; } catch { return []; }
}
// A fault of the run itself, not of the place: its pictures or files sit in that run's folder only, or it needed the live engine. It says
// nothing about whether the place can host the ticket, so a place that gave it counts as failed only from its second such fault (a run
// that keeps failing the same way there is not sent back for ever).
export const runLocalFault = why => /pictures?\b[^.]*\b(never reach|sit in|only in)|\b(attached )?files?\b[^.]*\b(sit|left|stay)\b[^.]*\b(run'?s? )?folder|\blive engine\b|outbound screen stops, so they stay|only this machine holds|attached files?\b[^\n]*\bon this machine only|could not be folded[^.]*cannot change to|cannot change to[^\n]*\/wt\//i.test(String(why ?? ''));
// A refusal that named a lack (`needs`) ends once the report of that place holds every name (farHas in the sheets module: the newest
// sheet and the settings, a stale build left out): the run is offered to the place again. No remote given: the report is not known here.
// A name the place already held when it refused (`held`: its report said browser: true, but for another site) is no lack the report can
// lift: that refusal stands for the run. A place that refused the same run twice for the same need (`times` 2) is not offered it again.
const lackOver = (db, { at: place, needs, held, times }, remote) => !!remote && place !== 'here' && Array.isArray(needs) && needs.length > 0 && !(held?.length) && !(times >= 2) && needs.every(n => (farHas(db, remote)[place] ?? []).includes(n));
// A launch fault: the place took no job (its job service was restarting, unreachable or full). It says nothing about whether the place can
// host the step, so it never pins a run away from that place: the run is offered the place again after a short wait.
export const LAUNCH_FAULT = /browser-down|owner-chrome-pid-changed|took no job|restarting|unreachable|ECONN(REFUSED|RESET)|temporarily unavailable/i;
export const isLaunchFault = (f, why = f?.why) => (f?.at ?? 'other') !== 'here' && LAUNCH_FAULT.test(String(why ?? ''));
export const LAUNCH_RETRY_MS = 30_000;
// The case of each refusal that was lifted (src/place.mjs asks placesLeft): lifted:<run id>:<place> = { run, ticket, machine, needs, refusedAt,
// liftedAt, ok }, written once when the place's report first holds the lack. ok: the run is offered that place now; false: the settings
// still hold it back (no slots there). `outcome-factory place --lifted --json` counts the cases in a row (liftedCases).
export const LIFTED = 'lifted:';
function noteLifts(db, runId, remote) {
  if (!remote || !runId) return;
  const held = placesHeld(db, remote);
  for (const f of failedAt(db, runId)) {
    const key = `${LIFTED}${runId}:${f.at}`;
    if (isLaunchFault(f) || !lackOver(db, f, remote) || db.kv(key) !== null) continue;
    db.kvJson(key, { run: runId, ticket: db.run(runId)?.ticket ?? null, machine: f.at, needs: f.needs, refusedAt: f.when ?? null, liftedAt: db.now(), ok: held.includes(f.at) });
  }
}
// The cases, newest first, and the newest ones in a row with ok true: a case with ok false ends the row.
export function liftedCases(db) {
  const cases = db.kvKeys(LIFTED).map(k => { try { return db.kvJson(k); } catch { return null; } }).filter(Boolean).sort((a, b) => b.liftedAt - a.liftedAt);
  const i = cases.findIndex(c => !c.ok);
  return { inARow: i < 0 ? cases.length : i, cases: cases.map(({ run, ticket, machine, needs, ok }) => ({ run, ticket, machine, needs, ok })) };
}
export const failedOn = (db, runId, remote) => new Set(failedAt(db, runId).filter(f => (f.config || !isLaunchFault(f)) && (!f['local'] || f.at === 'here' || f.n >= 2) && !lackOver(db, f, remote)).map(f => f.at));
// The places the settings hold now, in the order of PLACES: Railway cells while a burst is open or a cell is up and their limit is above 0,
// the other machine while its slots are above 0, and this machine always. With no remote slots there is this machine alone.
export function placesHeld(db, remote) {
  if (!remote) return ['here'];
  const other = limitOf(db, farKey(), remote.slots) > 0, cellsOn = !!(openBurst(db) || burstCells(db).length) && limitOf(db, cellsKey(), 1) > 0;
  return PLACES.filter(p => ({ cells: cellsOn, other, here: true })[p]);
}
// The places this run has not failed on, in the order of the rule: the other places it has not failed on, else this machine unless it
// failed here too. [] once it failed on every place the settings hold: the run that fails again then has no place left (moveOn). runId
// null: a new pick, which failed nowhere.
function untried(db, runId, remote) {
  const failed = failedOn(db, runId, remote);
  const must = mustHereOf(db, runId, remote);
  if (must) { failed.add('other'); failed.add('cells'); } // a step that needs this machine: no other place hosts it
  const away = placesHeld(db, remote).filter(p => p !== 'here' && !failed.has(p));
  return away.length ? away : failed.has('here') ? [] : ['here'];
}
// Where this run may go now, in the order of the rule: the places it has not failed on. Once it failed on every place the settings hold
// and its retry came, it goes on at the last place, this machine, so a waiting run always has a place. Every question of where a waiting
// run may go reads this; only moveOn asks whether a place is left after another failure (untried).
export function placesLeft(db, runId, remote) {
  noteLifts(db, runId, remote);
  const left = untried(db, runId, remote);
  return left.length ? left : ['here'];
}
export const mayHere = (db, runId, remote) => placesLeft(db, runId, remote)[0] === 'here';

// The run failed on the place it is at (a refused job, an answer that it cannot run there, a finding before the send, the limit stop, no
// answer after the set tries): the place joins the run's list and the run leaves it. Returns the places left (remote undefined: not
// known here, so this machine is taken as left).
// moved: the run is not between two tries of a step (src/runner.mjs), so it holds the mark MOVED and waits before its next agent step
// until the controller places it again (src/place.mjs goOn).
export const MOVED = 'cell:moved:'; // cell:moved:<run id> = the run left its place and has not been placed again
export const movedHere = (db, runId) => db.kv(`${MOVED}${runId}`) !== null;
export function failPlace(db, runId, why, remote = undefined, { at = kindOf(placeOf(db, runId)), moved = false, needs = [], config = false, head = null, screened = false } = {}) {
  const all = failedAt(db, runId), was = all.filter(f => f.at !== at), local = !config && runLocalFault(why);
  const n = local ? 1 + (all.find(f => f.at === at && f.local)?.n ?? 0) : 0;
  const names = needs.map(String), before = all.find(f => f.at === at), has = remote && at !== 'here' ? farHas(db, remote)[at] ?? [] : [];
  const held = names.filter(x => has.includes(x)), times = names.length && before?.needs?.join() === names.join() ? (before.times ?? 1) + 1 : 1;
  db.kvJson(`${FAILED_AT}${runId}`, [...was, { at, why: String(why ?? 'no reason given').slice(0, 300), ...(names.length ? { needs: names, when: db.now(), times, ...(held.length ? { held } : {}) } : {}), ...(local ? { local: true, n } : {}), ...(config ? { config: true } : {}), ...(head ? { head: String(head) } : {}), ...(screened ? { screened: true } : {}) }]);
  const must = !config && needsHere(why), tk = db.run(runId)?.ticket;
  if (must && tk) db.kvJson(`${MUST_HERE}${tk}`, { reason: must, at: db.now() });
  leaveFar(db, runId);
  if (moved) db.kv(`${MOVED}${runId}`, db.now());
  return remote === undefined ? ['here'] : untried(db, runId, remote);
}
// A run placed away whose next step cannot go there (it rewrites its branch, which needs a force push no job service makes) fails on that
// place between two steps (src/runner.mjs): it waits before its next agent step until it is placed again. False: it holds no place away.
export function leavePlace(db, runId, why) {
  if (!isAway(db, runId)) return false;
  failPlace(db, runId, why, undefined, { moved: true });
  return true;
}
// The error a step throws when its run failed on its place: the run is placed again by the rule, at once, and no try is charged (retryAt,
// lacks). Once it failed on every place the settings hold it ends as a failed step does, with one alarm that names the run and the reason.
export function moveOn(db, runId, why, remote, opts = {}) {
  const at = opts.at ?? kindOf(placeOf(db, runId)), left = failPlace(db, runId, why, remote, { at, needs: opts.needs ?? [], head: opts.head ?? null, screened: !!opts.screened });
  const text = String(why ?? 'no reason given').slice(0, 300);
  // A place that was only behind on config is no failed place for good: it is tried again once its files may have come.
  if (!left.length && forgetConfig(db, runId)) return later(db, `${PLACE_WORDS[at]} could not run this step (${text})`);
  if (!left.length) {
    const ticket = db.run(runId)?.ticket ?? null;
    try { db.alarm({ key: `placefail:${runId}`, ticket, text: `The run ${runId} failed on every place it may go. The last, ${PLACE_WORDS[at]}: ${text}` }); } catch {}
    return Object.assign(new Error(`the run failed on every place it may go; the last, ${PLACE_WORDS[at]}: ${text}`), { kind: 'fatal' });
  }
  return Object.assign(new Error(`${PLACE_WORDS[at]} could not run this step (${text}), so the run goes to ${left.map(p => PLACE_WORDS[p]).join(' or ')}`), { kind: 'transient', remote: true, lacks: true, retryAt: db.now() + (LAUNCH_FAULT.test(text) && at !== 'here' ? LAUNCH_RETRY_MS : 0) });
}

// ---- A place that is behind on the config repositories (adapters.agent.configRepos) cannot take the work that needs them: its job
// service refuses the job before it takes it, with a text that starts "config-behind:", and the engine's own machine finds it in its own
// update. Such a place is left for this run only: no machine or cell is marked down, nothing counts as a fault, and a run with no place
// left waits and then is placed from the start.
export const CONFIG_BEHIND = /\bconfig-behind:/;
export const CONFIG_RETRY_MS = 5 * 60_000;
export const configRefusal = e => !!e?.remoteDown && CONFIG_BEHIND.test(String(e.reason ?? e.message ?? ''));
const later = (db, message) => Object.assign(new Error(`${message}, so it is tried again in ${CONFIG_RETRY_MS / 60_000} minutes`), { kind: 'transient', remote: true, lacks: true, retryAt: (db?.now?.() ?? Date.now()) + CONFIG_RETRY_MS });
// Takes the places failed for config off the run's list, once the step they were behind for ended or no place is left. False: there was none.
export function forgetConfig(db, runId) {
  const all = failedAt(db, runId), rest = all.filter(f => !f.config);
  if (rest.length === all.length) return false;
  db.kvJson(`${FAILED_AT}${runId}`, rest);
  return true;
}
// The error of such a step. move false: the step can run nowhere else (or there is no run to place), so it only waits.
export function configMoveOn(db, runId, why, remote, { at, move = true } = {}) {
  const text = String(why).slice(0, 300);
  if (!move || !db || !runId) return later(db, text);
  const place = at ?? kindOf(placeOf(db, runId)), left = failPlace(db, runId, text, remote, { at: place, config: true });
  if (left.length) return Object.assign(new Error(`${PLACE_WORDS[place]} could not run this step (${text}), so the run goes to ${left.map(p => PLACE_WORDS[p]).join(' or ')}`), { kind: 'transient', remote: true, lacks: true, retryAt: db.now() });
  forgetConfig(db, runId);
  return later(db, `no place can run this step now (${text})`);
}

// A refusal of the branch (the push screen, edits no commit holds, a rewrite no job service may push) says nothing about the place: it is
// over once the branch has another head, or once its rewrite is made. Takes those places off the run's list, so the run is offered them
// again at its next step, and gives the names of the places; [] when every refusal stands. head: the head of the branch now. rewrite: a
// rewrite of the branch is still due. clean: no line of the branch holds text the push screen refuses; a branch that still does would only
// be refused again. A job that rewrote the branch by itself leaves a rewrite with a head: the step runs here before that is over.
export function offerAgain(db, runId, { head, rewrite = false, clean = true } = {}) {
  const all = failedAt(db, runId), moved = f => !!f.head && !!head && f.head !== head;
  const over = f => f.at !== 'here' && (!f.screened || clean) && (f.why === REWRITE_WHY ? !rewrite && (!f.head || moved(f)) : moved(f));
  const gone = all.filter(over);
  if (gone.length) db.kvJson(`${FAILED_AT}${runId}`, all.filter(f => !over(f)));
  const tk = db.run(runId)?.ticket; // the rewrite is over: the ticket's mark ends with its refusal
  if (tk && gone.some(f => f.why === REWRITE_WHY)) db.kvDelete(`${MUST_HERE}${tk}`);
  return gone.map(f => f.at);
}

// A job whose engine call got no answer stays on the machine that holds the engine link: the engine restarts in seconds to minutes, so the
// drop is no lack of that machine. The step waits there and runs again. Only a step that says so more than ENGINE_WAITS times in a row
// leaves: then the link of that machine is at fault, not a restart. enginewait:<run id> = the waits in a row; an ended step takes it off.
export const ENGINE_WAIT = 'enginewait:';
export const ENGINE_WAITS = 5, ENGINE_WAIT_MS = 30_000;
export function waitForEngine(db, runId, needs, has, why) {
  if (!needs.includes('engine') || !needs.every(n => (has ?? []).includes(n))) return null;
  const n = Number(db.kv(`${ENGINE_WAIT}${runId}`) ?? 0) + 1;
  if (n > ENGINE_WAITS) { db.kvDelete(`${ENGINE_WAIT}${runId}`); return null; }
  db.kv(`${ENGINE_WAIT}${runId}`, String(n));
  return Object.assign(new Error(`the live engine did not answer this step, so it waits on its machine and runs again there (${String(why ?? '').slice(0, 300)})`), { kind: 'transient', remote: true, retryAt: db.now() + ENGINE_WAIT_MS });
}

// The owner's command (outcome-factory place <id>): each waiting run of the ticket forgets every place it failed on and the mark that holds it,
// so the rule places it from the start. Returns the ids of the runs placed anew.
export function placeAnew(db, ticketId) {
  const runs = db.runsOf(ticketId).filter(r => r.state === 'waiting');
  const ids = runs.map(({ id }) => id);
  for (const id of ids) { db.kvDelete(`${FAILED_AT}${id}`); db.kvDelete(`${MOVED}${id}`); }
  return ids;
}

// Does a "blocked, with needs" answer fail the run on the place it came from? On this machine, the last place, it does only when the
// sheet says this machine lacks a need, or another place is still left to try: an answer that names only what this machine has is a question like any other, and no place is
// left for the run to go to (it raised the placefail alarm each time, with nothing a fix could change).
export const failsOnPlace = (db, runId, far, at, needs) => at !== 'here' || needs.some(n => !(far?.has?.here ?? []).includes(n)) || placesLeft(db, runId, far).some(p => p !== 'here');

// Did git refuse the push as a non-fast-forward (a rewritten branch, or one that moved)? Only that refusal counts as a rewrite. A
// push check (a hook: "prepush: N fault(s)") refuses a branch that did not move either, and that is no rewrite.
export const nonFastForward = text => /non-fast-forward|fetch first|tip of your current branch is behind|branch tip is behind its remote/i.test(String(text ?? ''));
// The faults a push check gave in a refused push's text: its own lines from the first "prepush:" line (else from the first hook or
// rejection line), without git's progress and hint lines, at most 1200 characters.
export function pushCheckFaults(text) {
  const lines = String(text ?? '').split('\n').map(l => l.replace(/^remote:\s?/, '').trimEnd()).filter(l => l.trim() && !/^(hint:|To |Everything up-to-date)/.test(l));
  let from = lines.findIndex(l => /prepush:/i.test(l));
  if (from < 0) from = lines.findIndex(l => /hook|rejected|refused|declined/i.test(l));
  return lines.slice(Math.max(from, 0)).join('\n').slice(0, 1200);
}
export const PUSHFAULTS = 'pushfaults:'; // pushfaults:<ticket id> = the faults the push check gave; the next try's brief holds them
// The push check names a private path by its kind alone and hides a file whose name holds one, so an agent read "private-path x22" and made
// the same files again (live, 2026-12-29: four drawings lost). What it means and how to find it, for the step's own agent, which also cleans the files its helpers left.
export const pathHint = faults => (/\bprivate-path\b/.test(String(faults ?? '')) ? 'A "private-path" is a path of a home folder of a real machine, such as /Users/<name>/ or /home/<name>/, in a file or in the name of a file or folder. ' +
  'Before you end, look for them in all you wrote, the .report folder included: grep -rnE "(/Users|/home)/[A-Za-z0-9._-]+" .report, and find .report | grep -E "Users|home-". Put a made-up path such as /srv/app in the place of each, and give each such file another name.\n' : '');
// refusedfiles:<ticket id> = { <file:line>: how often the push check refused it }, for the files of a design's screens. The push faults
// hold only the last refusal; a screen refused two tries ago is known from here, so its first drawing is not taken again.
export const REFUSEDFILES = 'refusedfiles:';
export function keepPushFaults(db, id, faults) {
  db.kv(`${PUSHFAULTS}${id}`, faults);
  const files = new Set(String(faults ?? '').match(/\.report\/design\/[^\s:]+(?::\d+)?/g) ?? []);
  if (!files.size) return;
  const was = db.kvJson(`${REFUSEDFILES}${id}`) ?? {};
  for (const f of files) was[f] = (was[f] ?? 0) + 1;
  db.kvJson(`${REFUSEDFILES}${id}`, was);
}

// The counts in the slot count table (src/slot-counts.mjs), else the settings: remoteSlots.slots and burst.cells. Read on
// every placement, so a change applies with no restart; a lower limit starts nothing new and lets running work finish.
export const limitOf = (db, kind, fallback) => {
  const v = db.slotCount?.(countOf(kind)) ?? db.kv(`${LIMIT}${kind}`); // the slot count table; a row of an earlier version until the first start folds it in
  return v === null ? fallback : Number(v);
};

// The burst cells (adapters/agent/railway.mjs) the engine knows, each { id, state, url, startedAt, upAt, idleSince, run }.
export const burstCells = db => db.kvKeys(CELL).map(k => { try { return db.kvJson(k); } catch { return null; } }).filter(Boolean);

// A job sent to a burst cell is open there until its call ends with the job over (an answer, or a fault the job runner gave back).
// The job runner's cancel reaches only the production host, never a cell: a job stopped here (a cancelled run, a step past its
// limit) or one whose job process was killed keeps running on its cell, and the cell takes no other job (live, 2026-12-22: the next
// job there was refused "at capacity", read as a cell that did not take the job). So such a cell takes no new run (src/place.mjs
// freeCell) and stops on the next tick (adapters/agent/railway.mjs): Railway's removal ends the job. A new cell starts on demand.
const cellAt = (db, runId) => cellIdOf(placeOf(db, runId));
// A job that ended closes the mark of every cell it holds, by the run and not by its place: a run that lost its place while its job
// ran (it stays here now, or was placed again) left the mark open, and the free cell stopped as busy for good.
export function cellJob(db, runId, open) {
  if (!open) { for (const key of db.kvKeys(JOB)) if (db.kvJson(key) === runId) db.kvDelete(key); return; }
  const id = cellAt(db, runId);
  if (id !== null) db.kvJson(`${JOB}${id}`, runId);
}
// cellsave:<cell id> = { until }: the job of a stopped step may still hold edits no commit holds on that cell. The cell is not removed
// until its cancel is answered (the job service saves the edits then) or the job's limit and REMOTE_GRACE have passed (railway.mjs sweep).
export const CELLSAVE = 'cellsave:';
export const cellSaving = (db, cellId) => { try { return Number(db.kvJson(`${CELLSAVE}${cellId}`)?.until) > db.now(); } catch { return false; } };
// The step's job was stopped here while it ran on its cell: the cell is not used again, and the run is placed again.
export function cellStopped(db, runId, why) {
  const id = cellAt(db, runId);
  if (id === null) return false;
  const c = burstCells(db).find(x => x.id === id);
  leaveFar(db, runId);
  if (c) db.kvJson(`${CELL}${c.id}`, { ...c, state: 'dead', run: null, why });
  return true;
}
// The keys of the runs placed on a burst cell, from one read of every place.
const placedOn = (db, cellId) => [...db.kvPrefixed(PLACE)].filter(([, at]) => at === cellMark(cellId)).map(([k]) => k).sort();
// Is the cell's job still open with no running run to wait for it? Then the cell is busy for good.
export const jobLeft = (db, id, holder) => { const r = db.kvJson(`${JOB}${id}`); return r !== null && r !== holder; };

// Has the run's burst cell gone from under it? A run that waits keeps its place `burst:<cell>`, but holds no cell meanwhile: the
// cell can stop while idle or be taken by another run (src/place.mjs takeCell). True when the cell is no longer up with an address,
// another run holds it (its record, an open job of another run, or another running run placed there), else false. A run on no
// burst cell is never gone.
export function cellGone(db, runId) {
  const id = cellAt(db, runId);
  if (id === null) return false;
  const c = burstCells(db).find(x => x.id === id);
  if (!c || c.state !== 'up' || !c.url) return true;
  if (c.run) return c.run !== runId;
  if (jobLeft(db, id, runId)) return true;
  return placedOn(db, id).some(k => k !== `${PLACE}${runId}` && db.run(k.slice(PLACE.length))?.state === 'running');
}

// A step on the other machine or a burst cell that must go back to the queue, or null when the fault `e` is the step's own: the job
// was not taken (remoteDown), or its burst cell went down while it held the run (LOST, adapters/agent/railway.mjs). The run loses its
// place and is placed again on the next tick (src/controller.mjs). The production host takes no new run for `downSec` (at capacity: farFull); a burst cell
// that did not take the job is not used again.
// A refused call (exit 2, or a job the service rejected): that place cannot run this run, so the run fails there and goes to the next
// place (moveOn), its card gives the refusal's own words, and the ticket's next run is placed as any other. remote: the remote slots.
export function farLost(db, runId, e, downSec, { remote, startChecks } = {}) {
  const at = String(placeOf(db, runId) ?? ''), lost = db.kv(`${LOST}${runId}`);
  if (!e?.remoteDown && lost === null) return null;
  // A machine whose start check failed (src/start-check.mjs) takes no job: the ticket is placed again, one alarm names the machine and the
  // reason, and no try is used. A Railway cell is not marked dead for it: it is sound and is asked again at the next job.
  const sc = lost === null && !e?.refused ? REFUSED.exec(String(e?.reason ?? e?.message ?? '')) : null;
  if (sc) {
    recordRemote({ machine: sc[1].trim(), passed: false, reason: String(e.reason ?? e.message).replace(/^[^:]*cannot take a job: /, '').slice(0, 500), file: startChecks });
    fault(db, `start-check:${sc[1].trim()}`, String(e.reason ?? e.message).replace(/^[^:]*cannot take a job: /, '').slice(0, 500));
    leaveFar(db, runId);
    if (cellIdOf(at) === null) farHold(db, downSec, e.reason ?? e.message, true);
    return Object.assign(new Error(e.message), { kind: 'transient', remote: true, retryAt: db.now() });
  }
  db.kv('sheets:ask', '1'); // a remote step call failed: the machines are asked for their sheets again (src/sheets.mjs)
  // A burst cell that got no address and answers from its own list runs an older job service: the cell is the fault, so it takes no new run
  // and stops once idle (older, behind), and the ticket is placed again (live, 2026-12-23: two tickets kept for one old cell).
  const refused = lost === null && e?.refused, listed = refused && cellIdOf(at) !== null && !e.addressed && /repo must be one of/i.test(String(e.refused));
  if (refused && !listed) {
    noteRefusal(db, runId, String(e.refused));
    return moveOn(db, runId, `its job was refused: ${e.refused}`, remote);
  }
  leaveFar(db, runId);
  db.kvDelete(`${LOST}${runId}`);
  // The logins have no room: every Railway cell is on hold, not this one (src/burst.mjs noRoomHold). The cell is sound, so it is not
  // marked dead, and no job goes to Railway nor a new cell starts until the hold ends.
  const noRoom = lost === null && cellIdOf(at) !== null && (e?.noRoom || NO_ROOM.test(String(e?.reason ?? e?.message ?? ''))) && !e?.refused;
  const oldCell = listed ? burstCells(db).find(x => x.id === cellIdOf(at)) : null;
  if (noRoom) {
    const reset = resetOf(e.reason ?? e.message), now = db.now();
    db.kvJson(NOROOM, { until: reset && reset > now ? reset : now + NOROOM_RECHECK_MS, ...(reset && reset > now && { reset: true }), why: String(e.reason ?? e.message).slice(0, 400) });
  } else if (oldCell) db.kvJson(`${CELL}${oldCell.id}`, { ...oldCell, run: null, older: true, behind: true });
  else if (cellIdOf(at) !== null) {
    const c = burstCells(db).find(x => x.id === cellIdOf(at));
    if (c) db.kvJson(`${CELL}${c.id}`, { ...c, state: 'dead', run: null, why: 'it did not take the job' });
  } else if (lost === null) {
    const why = e.reason ?? e.message;
    if (!e?.refused && AT_CAPACITY.test(String(why))) farFull(db, String(why));
    else farHold(db, downSec, why, !!e?.noRoom && !e?.refused);
  }
  return Object.assign(new Error(lost !== null ? `the burst cell ${lost} went down while it held the run: ${e?.message ?? 'no words'}` : e.message), { kind: 'transient', remote: true, retryAt: db.now() });
}

// Refusals before any job started, by their words (the branch, the numbers and the ids in them aside): REFUSALS_ALARM tickets refused
// alike within REFUSALS_MS are one fault of the job sender, so they raise one alarm, never one for each ticket. It ends with the first
// job taken once no row of refusals is left (farWorked): a row still in the window means the fault goes on, and ending the alarm then
// made it recover and raise again when the next equal refusals came (recovered 3 times in a day).
const REFUSALS = 'refusals', REFUSALS_ALARM = 3, REFUSALS_MS = 30 * 60_000;
const refusalsOf = db => { let all = []; try { all = (db.kvJson(REFUSALS) ?? []); } catch {} return all.filter(x => db.now() - x.at < REFUSALS_MS); };
const alike = (all, words) => new Set(all.filter(x => x.words === words).map(x => x.ticket)).size;
function noteRefusal(db, runId, text) {
  const words = text.replace(/\S*[\d/]\S*/g, '#').slice(0, 300), all = [...refusalsOf(db), { ticket: db.run(runId)?.ticket ?? runId, words, at: db.now() }].slice(-200);
  db.kvJson(REFUSALS, all);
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
  const was = db.kvJson(OUT);
  const since = was && now - was.last <= 2 * win ? was.since : now;
  db.kvJson(OUT, { since, last: now });
  const min = Math.round((now - since) / 60_000);
  if (now - since > win && !db.alarmed('engine:remote-down').count) fault(db, 'remote-down', `the other machine has taken no job for ${min} minute${min === 1 ? '' : 's'}: ${String(why).slice(0, 600)}`);
}
// What a full job service said of its slots (cell/receiver/index.mjs), in the words of the card. The engine sends a job only while it
// counts a free slot, so a job that holds one there and is not a running run of its ticket here is said too. The caller of a job of
// the engine is of:<ticket id>. An older service says only "at capacity".
const FULL_SAID = /(\d+) of (\d+) slots busy(?: \[([^\]]*)\])?/, HOLDERS_SHOWN = 4;
function fullWords(db, said) {
  const m = FULL_SAID.exec(said);
  if (!m) return 'the job service is at capacity';
  const counted = new Map(), holders = [], uncounted = new Set();
  for (const r of db.runsIn('running')) if (keptHost(placeOf(db, r.id)) === farKey()) counted.set(r.ticket, (counted.get(r.ticket) ?? 0) + 1);
  for (const part of (m[3] ?? '').split(', ')) {
    const [, caller, sec, stopping] = /^(\S+) (\d+)s( stopping)?$/.exec(part) ?? [];
    if (!caller) continue;
    const ticket = caller.startsWith('of:') ? caller.slice(3) : null, min = Math.floor(sec / 60);
    holders.push(`${ticket ?? `a job of ${caller}`} for ${min ? `${min} min` : 'under 1 min'}${stopping ? ', stopping' : ''}`);
    if (!ticket) continue;
    if (counted.get(ticket) > 0) counted.set(ticket, counted.get(ticket) - 1); else uncounted.add(ticket);
  }
  const list = [...holders.slice(0, HOLDERS_SHOWN), ...(holders.length > HOLDERS_SHOWN ? [`${holders.length - HOLDERS_SHOWN} more`] : [])];
  return `${m[1]} of ${m[2]} slots busy${list.length ? ` (${list.join(', ')})` : ''}${uncounted.size ? `; the engine does not count ${[...uncounted].join(', ')} as running there` : ''}`;
}
// Every slot of that machine is taken: it is up, and a slot frees as soon as a job ends. So the hold is short, starts no outage count
// and raises no alarm. A longer hold that runs stays as it is.
function farFull(db, said) {
  const until = db.now() + FULL_SEC * 1000, words = fullWords(db, said);
  if (Number(db.kv(DOWN) ?? 0) > until) return;
  db.kv(DOWN, until);
  db.kv(DOWN_WHY, `full: ${words}; tried again in ${FULL_SEC} s`);
  db.kvJson(DOWN_FULL, { until, words });
}
export function farUp(db) {
  for (const a of db.alarms?.() ?? []) if (a.key.startsWith('engine:start-check:')) { try { db.clearAlarm(a.key); } catch {} }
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
  if (!e?.remote || e.pushRefused || e.limitHit || REPLAYED.test(String(e.message ?? '')) || cellIdOf(placeOf(db, runId)) !== null) return;
  const words = (branch ? String(e.message ?? e).split(branch).join('') : String(e.message ?? e)).replace(/\b[0-9a-f]{7,64}\b|\d+/gi, '#').slice(0, 300);
  const was = db.kvJson(FAILS);
  const n = was?.words === words ? was.n + 1 : 1;
  db.kvJson(FAILS, { words, n });
  // The card shows the first 120 characters of the reason: what the job runner said comes first, without its "[name] " tag, and the
  // count after it (a copy engine with a closed address, 2026-12-22: the engine's own words filled all 120).
  if (n >= FAILS_IN_ROW) farHold(db, downSec, `${String(e.reason ?? e.message ?? e).replace(/^\[[^\]\s]+\] /, '').slice(0, 500)} (${n} jobs in a row failed there with the same words)`);
}

// A job there that answered ends the row of failures.
export const farWorked = (db, runId) => { if (db.kv(REFUSALS) !== null) { const all = refusalsOf(db); if (!all.length) { healed(db, 'job-refused'); db.kvDelete(REFUSALS); } } if (cellIdOf(placeOf(db, runId)) !== null) db.kvDelete(NOROOM); else db.kvDelete(FAILS); };
