// The readiness check and the slot split over lanes and pools. Plain code, no agent.
// An outcome lives in the lane of its home (its repository or team); every ticket of it runs there, except a job
// that a pool runs, which runs in that pool. Inside a lane, free slots go by outcome order; one outcome waits on
// another only through a blocker between their tickets. A ticket waiting on a blocker or an answer holds no slot.
import { layoutOf, modeOf, streamOf } from './lanes.mjs';
import { watchHold, holdsWork } from './watch.mjs';
import { signOf } from './sign.mjs';
import { unservedLines } from './filing-check.mjs';
import { isGate, faultFree, awaitsVersion } from './board-facts.mjs';
import { isPrPace, isRepoFault, BUDGET_WORDS } from './error-kind.mjs';
import { handParked } from './hand-park.mjs';
import { ARCHIVED_REASON } from './archived-wait.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { hostOf, homeKey, farKey, keyHolding } from '../adapters/hosts.mjs';
import { isAway, cellGone, failedAt, PLACE_WORDS } from '../adapters/agent/cells.mjs';
import { restartHold, THIS_MACHINE } from './restart-gate.mjs';
import { mayLand } from './landing-step.mjs';
import { CLOSED_STAGE, LIVE_STAGES } from './stage.mjs';
import { missingOf } from './missing.mjs';
import { changeApps } from './browser-field.mjs';
import { appBlocker, appWhy } from './write-block.mjs';
import { SIDE_JOBS, HERE_JOBS, OWN_CLOCK, lineReviewKey } from './job-kinds.mjs';
import { clock } from './time.mjs';

export { signOf };

// ctx (optional, from plan): byId, every ticket by id; asked, the ids with an open question; billed, the repositories with
// an open billing alarm; watched, the lines of each outcome with a line at wait; fixes, the outcomes a watch files its findings under. Saves a query per ticket.
const heldBy = t => ((t.intent ?? 'open') !== 'open' ? `held: its intent is ${t.intent}` : null);

// The start path asks only the intent half (holdReason); a waiting run asks both before it resumes, and so does the stop of a run.
// A stop sign and a lane that is off hold it too, also a run on its way to merge: its agent is the one that merges.
export function mayMove(t, B, L) {
  const at = B.route(t);
  const lane = at && [...L.lanes, ...L.pools].find(x => x.id === at);
  return !heldBy(t) && !!lane && modeOf(lane) === 'live' && !B.signed(t);
}


// The open work behind a finished blocker, however far back: what it waited on, and what its outcomes waited on. A blocker
// that is done says nothing about its own blockers: a link added to finished work still holds everything after it.
export function behind(get, id, memo = new Map(), awaits = () => false) {
  if (memo.has(id)) return memo.get(id);
  memo.set(id, []); // a loop ends here
  const out = new Set(), path = new Set();
  for (let a = get(id), hops = 0; a && !path.has(a.id) && hops < 50; a = a.parent ? get(a.parent) : null, hops++) {
    path.add(a.id);
    for (const b of a.blockers ?? []) {
      const x = get(b);
      if (!x || path.has(b) || (a.id !== id && x.parent === a.id)) continue;
      if (x.stage === 'done' && !awaits(x)) for (const o of behind(get, b, memo, awaits)) out.add(o);
      else if (x.stage === 'done') out.add(b);
      else if (!settled(x)) out.add(b);
    }
  }
  memo.set(id, [...out]);
  return memo.get(id);
}

// The first reason a ticket is not ready, as { code, text, n? }, or null. The planner and the explainer both ask this one
// function, so the rules and their reasons cannot drift.
// A work ticket that arrived with no repo label and none could be taken for it (src/unstick.mjs): parked by this one flag, which a
// repository lifts, or child tickets (it is an outcome then, and runs its review). It starts no run, so it is never sent back.
export const NO_REPO = id => `norepo:${id}:`;
export const NO_REPO_TEXT = 'held: it has no repo: label. Add one, or answer which repository';
// A work ticket whose one repo: label names no repository of the engine has no job (src/unstick.mjs unknownRepoRule): this flag, per
// ticket and name, holds the card's reason (the known names), and one alarm says so. The name changed or made known ends it.
export const UNKNOWN_REPO = (id, repo) => `unknownrepo:${id}:${repo}:`;
export const NOT_FILED = 'Not fully filed';
// A work ticket with two repo: labels (a hand edit in the tracker after the filing check) is refused a job by the tracker adapter:
// it is held with one reason naming both labels, starts no run, and is never split (the session that files it splits it).
export const repoLabels = t => (t.labels ?? []).filter(n => String(n).startsWith('repo:'));
export const TWO_REPOS_TEXT = names => `held: it has ${names.length} repo labels (${names.join(', ')}). Keep one, or file one ticket per repository`;
export function holdReason(db, t, ctx) {
  if (!['new', 'ready'].includes(t.stage)) return { code: 'stage', text: `stage is ${t.stage}` };
  // A ticket that is not in the connected tracker starts nothing until src/off-tracker.mjs has filed it there and closed it here.
  const tracker = ctx ? ctx.tracker : db.tracker?.();
  if (tracker && t.source !== tracker) return { code: 'tracker', text: `held: it is not in ${tracker}; the engine files it there` };
  const sign = signOf(t, id => (ctx ? ctx.byId.get(id) : db.ticket(id)), id => (ctx ? ctx.kids.get(id) ?? [] : db.children(id)), ctx?.signs);
  if (sign) return { code: 'signed', text: sign === t.id ? 'held: a stop sign is on it' : `held: the stop sign on ${sign}`, sign };
  if (heldBy(t)) return { code: 'intent', text: heldBy(t) };
  if (isGate(t)) return { code: 'gate', text: 'a gate: it closes with its outcome' };
  // A ticket with a job whose repository the engine does not list (the repository left the config after the job was set) holds too:
  // its run would only break at the agent step with no cause (src/unstick.mjs unknownRepoRule sets the flag).
  const unlisted = t.job && t.repo ? (ctx?.unknown ? ctx.unknown.get(UNKNOWN_REPO(t.id, t.repo)) : db.keyed(UNKNOWN_REPO(t.id, t.repo))[0]?.body.text) : null;
  if (unlisted) return { code: 'unknownrepo', text: unlisted };
  if (!t.job) {
    if (repoLabels(t).length > 1) return { code: 'tworepos', text: TWO_REPOS_TEXT(repoLabels(t)) };
    const unknown = t.repo ? (ctx?.unknown ? ctx.unknown.get(UNKNOWN_REPO(t.id, t.repo)) : db.keyed(UNKNOWN_REPO(t.id, t.repo))[0]?.body.text) : null;
    return unknown ? { code: 'unknownrepo', text: unknown } : { code: 'nojob', text: 'no job is set' };
  }
  if (!t.repo && (ctx?.noRepo ? ctx.noRepo.has(t.id) : db.keyed(NO_REPO(t.id)).length) && !(ctx ? ctx.kids.get(t.id) ?? [] : db.children(t.id)).length) return { code: 'norepo', text: NO_REPO_TEXT };
  // The blocker walk reads tickets only, so for a board ticket it is kept on the board view until a ticket changes: the start plan
  // and the withdraw plan of one tick, and the ticks after it while only runs and steps change, judge each ticket's links once.
  const base = ctx?.blocks && ctx.byId.get(t.id);
  const keep = base && base.blockers === t.blockers && base.closedBlockers === t.closedBlockers && base.parent === t.parent;
  if (keep && !ctx.blocks.has(t.id)) { const b = blockHold(db, t, ctx); ctx.blocks.set(t.id, b && Object.freeze({ ...b, open: Object.freeze(b.open) })); } // shared: frozen
  const blocked = keep ? ctx.blocks.get(t.id) : blockHold(db, t, ctx);
  if (blocked) return blocked;
  const changing = appHold(db, t, ctx);
  if (changing) return changing;
  const kids = ctx ? ctx.kids.get(t.id) ?? [] : db.children(t.id);
  // An outcome with a Done-when line that no session ticket serves is not fully filed: it starts nothing, and the engine never
  // writes its first tickets (a review that sees only the outcome text loses what the shaping session knew). The session files them.
  const unfiled = t.job === 'review' ? unservedLines(db.lines(t.id), kids) : []; // the view keeps each outcome's lines until a line is written
  if (unfiled.length) return { code: 'unfiled', text: `${NOT_FILED}: line${unfiled.length > 1 ? 's' : ''} ${unfiled.join(', ')} ${unfiled.length > 1 ? 'have' : 'has'} no session ticket`, lines: unfiled };
  // A child that reads Done but has an open question is open work: the tracker showing back a Done the engine pushed before it took
  // the ticket back for the owner's pick never lets its outcome review before he has answered. His own close settles the question
  // (src/questions.mjs). The planner's list of open questions answers with no query; a caller with no list asks the database.
  const asked = id => (ctx ? ctx.asked.has(id) : holdsWork(db, id));
  const n = kids.filter(k => openKid(k, asked)).length;
  const gaps = t.job === 'review' && gapLines(db, t, kids, asked).length > 0; // a proof line whose finished work left a gap: its review starts now
  // Children a person parked while in progress are named, so an outcome that waits on work held by hand says so (src/hand-park.mjs).
  const hand = n ? kids.filter(k => handParked(db, k) !== null).length : 0;
  if (n && !gaps && !staleLeft(db, t, kids) && !finishedLines(db, t, kids, asked).length) return { code: 'kids', text: `waits for ${n} open child ticket${n === 1 ? '' : 's'}${hand ? `, ${hand === n ? (n === 1 ? 'it' : 'all') : hand} held by hand` : ''}`, n, ...(hand ? { hand } : {}) };
  if (ctx ? ctx.billed.has(t.repo ?? '') : billingHold(db, t.repo)) return { code: 'billing', text: 'held: the repository has an open billing question' };
  // The planner's list is the open questions themselves, so it needs no second query; a caller with no list asks once.
  if (asked(t.id)) return { code: 'question', text: 'Waits for your answer' };
  // A watched outcome waits for its next look, a wake event or its date (src/watch.mjs): no slot, no agent until then. A finished child
  // on no line that left a part open starts that look at once (looseLeft).
  const watch = gaps ? null : watchHold(db, t.id, ctx?.watched ? ctx.watched.get(t.id) ?? [] : db.lines(t.id));
  if (watch && !(t.job === 'review' && looseLeft(db, t, kids))) return { code: 'watch', ...watch };
  // A ticket starts the same job again only when something changed since its last run ended (src/restart-gate.mjs). The start plan
  // (ctx.gate 'plan') asks for it itself when it places the ticket, so it can report a start that something tried: planState.
  const unchanged = ctx?.gate === 'plan' ? null : ctx?.judged && !ctx.judged.has(t.id) ? null : restartHold(db, t, { side: [...OWN_CLOCK] });
  return unchanged && { code: 'unchanged', ...unchanged };
}

// One ticket at a time may hold changes for an app (src/write-block.mjs appBlocker): a ticket whose block names changes for an app waits
// while another open run belongs to a ticket that names changes for the same app. A ticket with a run of its own open is the holder and
// is never held here (the withdraw plan asks about it too). A ticket that only reads names no changes and never waits.
function appHold(db, t, ctx) {
  const apps = changeApps(t.body);
  if (!apps.length) return null;
  const get = id => (ctx ? ctx.byId.get(id) : db.ticket(id));
  const runs = db.openRuns().filter(r => !SIDE_JOBS.has(r.job));
  if (runs.some(r => r.ticket === t.id)) return null;
  const holders = [...new Set(runs.map(r => r.ticket))].map(id => ({ ticket: id, apps: changeApps(get(id)?.body) }));
  const blocker = appBlocker(t.id, apps, holders);
  if (!blocker) return null;
  const shared = apps.filter(a => holders.find(h => h.ticket === blocker).apps.includes(a));
  return { code: 'appchange', text: appWhy(blocker, shared), on: [blocker] };
}

// Why a ticket's blockers, or its outcomes' blockers, hold it, as a hold reason, or null (holdReason's blocker part).
function blockHold(db, t, ctx) {
  const get = id => (ctx ? ctx.byId.get(id) : db.ticket(id));
  const memo = ctx ? (ctx.behind ??= new Map()) : new Map();
  const awaits = x => awaitsVersion(db, x, ctx);
  // The ticket and the outcomes above it: work behind a finished blocker never holds on these.
  const own = new Set();
  for (let a = t, hops = 0; a && !own.has(a.id) && hops < 50; a = a.parent ? get(a.parent) : null, hops++) own.add(a.id);
  // A blocker the tracker cancelled holds nothing: its work will never be done, so waiting on it waits forever.
  // A blocker the board never read that the tracker reports closed (done or cancelled) holds nothing either; one it reports open, or
  // whose state it never said, still holds.
  const waits = (bs, closed = []) => [...new Set(bs.flatMap(b => (get(b)?.stage === 'done' && !awaits(get(b)) ? behind(get, b, memo, awaits).filter(o => !own.has(o)) : cancelled(get(b)) || (!awaits(get(b)) && faultFree(db, b, ctx)) || (!get(b) && closed.includes(b)) ? [] : [b])))];
  // A blocker stopped for any other reason (failed, gave up) still holds; its name says so, and src/unstick.mjs asks the owner once.
  const named = ids => ids.map(b => (get(b)?.stage === 'stopped' ? `${b} (stopped)` : b)).join(', ');
  const open = waits(t.blockers ?? [], t.closedBlockers);
  const versions = ids => (ids.every(b => awaits(get(b))) ? `Waits for the engine version that has the fix ${ids.join(', ')}` : null);
  // A leftover ticket ("Build what X left undone") whose source X stopped without being done says so, and does not start by itself.
  const src = /^Build what (\S+) left undone/.exec(t.title ?? '')?.[1], lost = src && open.includes(src) && get(src)?.stage === 'stopped' ? src : null;
  if (open.length) return { code: 'blocked', text: lost ? `Blocked by ${named(open)}: ${lost} stopped without being done, so this ticket does not start by itself` : versions(open) ?? `Blocked by ${named(open)}`, open };
  // A blocked outcome holds everything under it, however deep: an outcome's blockers mean its work waits, not only its
  // review. A blocker that is this ticket, a ticket between it and that outcome, or a child of that outcome is its own work, never a hold.
  const path = new Set([t.id]);
  for (let p = t.parent, hops = 0; p && !path.has(p) && hops < 50; hops++) {
    const a = ctx ? ctx.byId.get(p) : db.ticket(p);
    if (!a) break;
    path.add(a.id);
    // Its own work, at any depth, never holds it, so a blocker behind a finished one that sits under it does not either.
    const inside = id => { for (let x = get(id), n = 0; x && n < 50; x = x.parent ? get(x.parent) : null, n++) if (x.parent === a.id) return true; return false; };
    const direct = (a.blockers ?? []).filter(b => !path.has(b) && get(b)?.parent !== a.id);
    const up = waits(direct, a.closedBlockers).filter(b => !path.has(b) && (direct.includes(b) || !inside(b)));
    if (up.length) return { code: 'blocked', text: versions(up) ?? `its outcome ${a.id} is blocked by ${named(up)}`, open: up, outcome: a.id };
    p = a.parent;
  }
  // A link between tickets of two outcomes, such as one added by hand in the tracker, is read as a link between those outcomes: the
  // engine cannot stop such a link, so it starts nothing early on one. Everything under the waiting outcome holds until that blocker is done.
  const top = id => { let x = get(id); for (let n = 0; x?.parent && get(x.parent) && n < 50; n++) x = get(x.parent); return x?.id ?? id; };
  const root = top(t.id), memo2 = ctx ? (ctx.cross ??= new Map()) : new Map();
  if (!memo2.has(root)) memo2.set(root, crossHold(db, root, get, top, ctx, memo, named));
  return memo2.get(root);
}

// The first open ticket under outcome `root` linked to an open ticket of another outcome, as a hold reason, or null.
// A finished or cancelled ticket's link holds nothing new; so does a link to a cancelled ticket, to a lone ticket or to one not on
// the board.
function crossHold(db, root, get, top, ctx, memo, named) {
  const kidsOf = id => (ctx ? ctx.kids.get(id) ?? [] : db.children(id));
  const seen = new Set([root]);
  for (const q = [...kidsOf(root)]; q.length;) {
    const x = q.shift();
    for (const k of kidsOf(x.id)) if (!seen.has(k.id)) { seen.add(k.id); q.push(k); }
    if (settled(x)) continue;
    for (const b of x.blockers ?? []) {
      const bt = get(b);
      // Only a ticket of another outcome: one the board knows that sits under an outcome. A lone ticket or one the board never read
      // holds only the ticket linked to it, as before.
      if (!bt?.parent || cancelled(bt) || top(b) === root) continue;
      const awaits = y => awaitsVersion(db, y, ctx);
      const open = (bt?.stage === 'done' && !awaits(bt) ? behind(get, b, memo, awaits) : [b]).filter(w => top(w) !== root);
      if (open.length) return { code: 'blocked', text: `${x.id} is blocked by ${b}, a ticket of another outcome: the link is read as an outcome link, so ${root} waits on ${named(open)}`, open, outcome: root };
    }
  }
  return null;
}

const openKid = (k, asked) => !isGate(k) && (!settled(k) || (k.stage === 'done' && asked(k.id)));

// The Done-when lines a line review judges while other work of the outcome is still open: every work child that serves the line is
// done or stopped with no open question, and the line was not judged since the last of them finished. Lines that finish together
// share one run; with no child open, the whole review runs instead and this is empty. An outcome with one line has no line
// review for a finished line: its one review is the whole review. A line with a proof is never judged by a review: the proof check
// reads it (src/proof-read.mjs).
export function finishedLines(db, t, kids = db.children(t.id), asked = id => db.openQuestion(id) !== null) {
  const work = kids.filter(k => !isGate(k));
  if (!work.some(k => openKid(k, asked))) return [];
  const all = db.lines(t.id);
  const doneAt = k => db.entries(k.id, 'stage').filter(e => CLOSED_STAGE.includes(e.body.stage)).at(-1)?.at ?? 0;
  return all.filter(l => {
    if (l.proof) return false;
    const mine = work.filter(k => [k.line].flat().includes(l.line));
    return all.length > 1 && mine.length > 0 && !mine.some(k => openKid(k, asked)) && (l.at == null || l.at < Math.max(...mine.map(doneAt)));
  }).map(l => l.line);
}

// The lines with a proof that need a ticket and have none: every work child that serves the line is done or stopped with no open
// question, and a finished one reported a missing part or a finding (src/build-findings.mjs missingOf), or the line reads not met (red).
// The review never judges such a line: it only files for it. Each finish is looked at once: the review that ran leaves a `gaps:<run>`
// note with the finishes it saw (src/steps.mjs outcome.apply), and only a later finish, or a proof that turned red since, counts again.
// Returns [{ line, why: 'missing' | 'red', reason, finished: ['<ticket>@<time>'], left: [the tickets that left a part open since the last look] }].
export const GAPS = 'gaps:';
export function gapLines(db, t, kids = db.children(t.id), asked = id => db.openQuestion(id) !== null) {
  const lines = db.lines(t.id).filter(l => l.proof && !l.settled && l.state !== 'met' && l.mark?.state !== 'met');
  if (!lines.length) return [];
  const work = kids.filter(k => !isGate(k)), looks = db.entries(t.id, 'note').filter(e => e.key.startsWith(GAPS)).flatMap(e => e.body.looked ?? []);
  const doneAt = k => db.entries(k.id, 'stage').filter(e => CLOSED_STAGE.includes(e.body.stage)).at(-1)?.at ?? 0;
  return lines.flatMap(l => {
    const mine = work.filter(k => [k.line].flat().includes(l.line));
    if (!mine.length || mine.some(k => openKid(k, asked))) return [];
    const name = l.key ?? l.line, past = looks.filter(x => x.name === name), seen = new Set(past.flatMap(x => x.finished ?? []));
    const at = k => `${k.id}@${doneAt(k)}`, fresh = mine.filter(k => !seen.has(at(k)));
    const said = fresh.filter(k => { const m = missingOf(db, k.id); return m.missing.length || m.findings.length; });
    const red = l.state === 'not met' && (fresh.length > 0 || past.at(-1)?.why !== 'red');
    if (!said.length && !red) return [];
    return [{ line: l.line, name, why: red ? 'red' : 'missing', reason: [red && (l.mark?.reason ?? 'its proof is not met'), said.length && `${said.map(k => k.id).join(', ')} left a part open`].filter(Boolean).join('; '), finished: mine.map(at), left: said.map(k => k.id) }];
  });
}

// A finished child on no line that left a part open after the last whole review of the outcome started: no line of its own brings a
// review, so the outcome's next look starts now. That look reads it, so one record starts one look.
function looseLeft(db, t, kids) {
  const loose = kids.filter(k => !isGate(k) && CLOSED_STAGE.includes(k.stage) && ![k.line].flat().some(Number.isInteger)).map(k => missingOf(db, k.id)).filter(m => m.missing.length || m.findings.length);
  if (!loose.length) return false;
  const lineOnly = new Set(db.entries(t.id, 'note').map(e => e.key)), last = db.runsOf(t.id).findLast(r => r.state === 'done' && !lineOnly.has(lineReviewKey(r.id)));
  return loose.some(m => m.time > (last?.started ?? 0));
}

// Whether the gaps alone start this review: no line is ready for a judgment, and other work is open or the lines only watch. Such a
// run is a line review with no line to judge, never the whole review.
export const gapsOnly = (db, t, kids = db.children(t.id), asked = id => db.openQuestion(id) !== null) =>
  kids.some(k => openKid(k, asked)) || watchHold(db, t.id, db.lines(t.id)) !== null;

// A review that filed nothing because the tree changed while it ran (a `stale:<run>` note) does not wait for the open children
// when a Done-when line it left unmet has no open ticket: it runs again on the next tick and files that line's fix. This is the
// after-build path only: an outcome reaches a review once a session ticket serves every line (holdReason's unfiled hold).
function staleLeft(db, t, kids) {
  // The notes first: they are kept until this ticket gets one, while a write to any run of the board has every ticket's runs read again.
  const stale = db.entries(t.id, 'note').filter(e => e.key.startsWith('stale:'));
  if (!stale.length) return false;
  const last = db.runsOf(t.id).findLast(r => r.state === 'done');
  if (!last || !stale.some(e => e.key === `stale:${last.id}`)) return false;
  const served = new Set(kids.filter(k => !isGate(k) && !CLOSED_STAGE.includes(k.stage)).flatMap(k => [k.line].flat()));
  return db.lines(t.id).some(l => l.state === 'not met' && !served.has(l.line));
}

// GitHub refused a repository's checks for the account's billing and the owner has not answered the question yet: no
// ticket of that repository is claimed.
export const billingKey = repo => `billing:${repo ?? ''}:`;
export function billingHold(db, repo) {
  const a = db.keyed(billingKey(repo)).at(-1);
  // A repository that joined another ticket's question names the carrying ticket and round in `on`: that answer lifts its hold.
  const at = a?.body.on?.ticket ?? a?.ticket;
  return a && !db.entries(at, 'answer').some(x => x.round === a.body.round) ? a : null;
}

// The shortest loop of open blockers that leads from a ticket back to itself, or null.
function cycleOf(byId, id) {
  const prev = { [id]: null };
  for (const q = [id]; q.length;) {
    const v = q.shift();
    for (const b of byId.get(v)?.blockers ?? []) {
      if (b === id) { const path = [id]; for (let x = v; x !== id; x = prev[x]) path.splice(1, 0, x); return [...path, id]; }
      if (!(b in prev) && byId.get(b) && byId.get(b).stage !== 'done' && !cancelled(byId.get(b))) { prev[b] = v; q.push(b); }
    }
  }
  return null;
}

export const UNPLACED_TITLE = /^\s*(parent:\s*)?unplaced work\b/i;
// No line (work stream) will run it: the board says so before any other reason, so an outcome with open children never reads as moving.
export const NO_LINE = 'Not running: no line';
export const UNPLACED_WHY = `${NO_LINE}. Put its outcome in a work stream (a stream:<id> label) to run it`;
export const NO_LANE_WHY = `${NO_LINE}. No work stream takes its job`;
export const outcomeKey = t => t.outcome ?? t.parent ?? t.id;
export const settled = t => CLOSED_STAGE.includes(t.stage);
// A stopped ticket the tracker cancelled, not one that failed or gave up.
export const cancelled = t => !!t && t.stage === 'stopped' && t.intent === 'cancelled';
// The blockers of a ticket the tracker cancelled: they no longer hold it, and its why says so.
const droppedBlockers = (db, t) => (t.blockers ?? []).filter(b => cancelled(db.ticket(b)));
export { isGate }; // the one test of a gate (src/board-facts.mjs)
// Urgent: the tracker's priority 1. It goes before every other ready ticket, whatever its lane, outcome or rank.
const isUrgent = t => t.priority === 1;
// The one rule for when the mark counts (the start plan and the throughput forecast read it): the ticket is not held (Backlog and
// the like) and its work stream is on. A run that already goes on (`goes`) keeps its rank until it ends.
export const urgentCounts = (B, L, t, goes = false) => isUrgent(t) && (goes || ((t.intent ?? 'open') === 'open' && L.lanes.find(l => l.id === B.place.get(outcomeKey(t))?.lane)?.mode !== 'off'));

// Returns { place: Map(key -> { id, lane, order, home, done, tickets }), route(t) }; all: every ticket. Built from the tickets and
// outcomes tables alone, so for the board's own list it is kept in the read view until one of them changes: a tick asks for it five
// times. Shared: read only.
export function board(db, L, all = db.tickets()) {
  return db.viewMemo && all === db.tickets() ? db.viewMemo(`board:${JSON.stringify(L)}`, ['tickets', 'outcomes'], () => placeAll(db, L, all)) : placeAll(db, L, all);
}
function placeAll(db, L, all) {
  const byKey = new Map();
  for (const t of all) { const k = outcomeKey(t); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(t); }
  const rows = new Map(db.outcomes().map(o => [o.id, o]));
  const laneOfValue = new Map(), streams = new Set(L.lanes.filter(l => !l.catchAll).map(l => l.id));
  for (const l of L.lanes) if (!l.catchAll) for (const v of l.values ?? []) laneOfValue.set(v, l.id);
  const laneById = new Map(L.lanes.map(l => [l.id, l]));
  const catchAll = L.lanes.find(l => l.catchAll)?.id ?? null;
  const poolOfJob = new Map();
  for (const p of L.pools) for (const j of p.jobs) poolOfJob.set(j, p.id);
  const place = new Map();
  // Membership is a ticket fact: a stream:<id> label on an outcome head places it in that work stream, keyed or not. An outcome with
  // no such label takes the stream of the nearest outcome above it that has one. An outcome filed from a ticket's answer (the owner's
  // picks) sits beside its source, not under it, and carries the source's label (src/child.mjs fileChild). A label naming no stream,
  // or the catch-all, places nothing.
  const idOf = new Map(all.map(t => [t.id, t]));
  const inherited = (k, seen = new Set()) => {
    if (seen.has(k)) return null;
    seen.add(k);
    const h = idOf.get(k), s = streamOf(h);
    if (streams.has(s)) return s;
    return h?.parent ? inherited(h.parent, seen) : null;
  };
  for (const [k, ts] of byKey) {
    const head = ts.find(t => t.id === k);
    // Home: the head's own repo (or team). With none it stays null (the catch-all lane, unless its own labels name one lane),
    // whatever its tickets use, so a ticket added or changed never moves it. Only an outcome with no head ticket (a project) takes the
    // most common one among its tickets, and the most common stream: label among them.
    let home = head?.[L.key] ?? null, labelled = null;
    if (!head) {
      const most = of => { const n = {}; for (const t of ts) { const v = of(t); if (v) n[v] = (n[v] ?? 0) + 1; } return Object.entries(n).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null; };
      home = most(t => t[L.key]);
      labelled = most(t => (streams.has(streamOf(t)) ? streamOf(t) : null)); // the same for its stream: label
    }
    const rest = ts.filter(t => t.id !== k);
    const done = head ? settled(head) || (rest.length > 0 && rest.every(settled)) : ts.every(settled);
    const row = rows.get(k) ?? { order: Infinity, created: 0 };
    // An outcome that names several repositories (one repo: label each, no single home) runs in the one lane that holds them all.
    const spans = !home && L.key === 'repo' ? new Set((head?.labels ?? []).filter(n => n.startsWith('repo:')).map(n => laneOfValue.get(n.slice(5)) ?? null)) : new Set();
    place.set(k, { id: k, lane: inherited(k) ?? labelled ?? (home && laneOfValue.get(home)) ?? (spans.size === 1 ? [...spans][0] : null) ?? catchAll, order: row.order, created: row.created, home, done, tickets: ts });
  }
  const cells = new Map();
  for (const p of place.values()) { const c = p.lane ?? ''; if (!cells.has(c)) cells.set(c, []); cells.get(c).push(p); }
  for (const c of cells.values()) c.sort((a, b) => a.order - b.order || a.created - b.created || a.id.localeCompare(b.id)).forEach((p, i) => { p.pos = i; });
  const byId = new Map(all.map(t => [t.id, t]));
  // Unplaced: work tied to no outcome never starts. Its holding outcome is titled "Unplaced work", it sits in the catch-all
  // lane, or it has no outcome at all (no parent, no children, not itself an outcome head: a loose ticket). A run already going finishes.
  const hasChild = new Set(); // the ids some ticket names as its parent or outcome: read once, not by a scan of the board for each loose ticket
  for (const x of all) { if (x.parent) hasChild.add(x.parent); if (x.outcome) hasChild.add(x.outcome); }
  const unplaced = t => {
    const k = outcomeKey(t), head = byId.get(k);
    if (UNPLACED_TITLE.test(head?.title ?? '')) return true;
    // A board with only a catch-all lane places nothing, so there the lane and the loose ticket are not unplaced.
    if (!L.lanes.some(l => !l.catchAll)) return false;
    if (catchAll && place.get(k)?.lane === catchAll) return true;
    return k === t.id && !t.outcome && !t.parent && t.job !== 'review' && !hasChild.has(t.id);
  };
  const route = t => {
    if (poolOfJob.has(t.job)) return poolOfJob.get(t.job);
    const lane = place.get(outcomeKey(t))?.lane ?? null;
    const jobs = laneById.get(lane)?.jobs;
    return lane && (!jobs?.length || jobs.includes(t.job)) ? lane : null;
  };
  const signs = new Map(), kids = new Map();
  for (const t of all) if (t.parent) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
  const signed = t => !!signOf(t, id => byId.get(id), id => kids.get(id) ?? [], signs);
  return { place, route, unplaced, signed };
}

// A ticket in no work stream: nothing would ever start it. The same rule the scheduler holds work by (unplaced, route), asked
// before the engine relies on a ticket or files one. A board with no stream of its own places nothing, so none is left out there.
export function inNoStream(db, lanes, ticket) {
  if (!(lanes ?? []).some(l => !l.catchAll)) return false;
  if (ticket.parent && !db.ticket(ticket.parent)) return true;
  const all = [...db.tickets().filter(t => t.id !== ticket.id), ticket];
  const B = board(db, layoutOf(lanes), all);
  return B.unplaced(ticket) || !B.route(ticket);
}

// A stream that lists its jobs, and no pool, takes `job`: a ticket the engine moved to it would never start.
export function jobUntaken(db, L, ticket, job) {
  const B = board(db, L, [...db.tickets().filter(t => t.id !== ticket.id), ticket]);
  return !!B.route(ticket) && !B.route({ ...ticket, job });
}
export const UNTAKEN = (from, job) => `This ticket is page work, but it stays on the ${from} job: no work stream or pool that holds it takes the ${job} job. Add ${job} to the stream's jobs to run it there.`;

// Inside one outcome, work that already runs (keep) goes before the tickets that wait, and only then the tracker's rank: the tracker
// gives a ticket a new rank when its build starts (Linear moves it to In Progress), often below its waiting siblings. Ranked first,
// the withdraw plan pulled each build the start plan had just picked and the next sibling started (live, 2026-12-17: six of one
// outcome, each withdrawn after 7 s to 2 min).
const byTurn = (B, keep = new Set()) => (a, b) => {
  const pa = B.place.get(outcomeKey(a)), pb = B.place.get(outcomeKey(b));
  return pa.order - pb.order || pa.created - pb.created || keep.has(b.id) - keep.has(a.id) || b.rank - a.rank || a.id.localeCompare(b.id);
};

// The runs that only re-check a wait and hold no slot: a run with a step waiting, and a run whose pull request is open
// and whose agent work is over (no agent step running or sent back). That run wakes on each check or merge event to read
// its wait again; counted as working, each wake took a slot back and the engine withdrew other running work for it
// (live: 32 runs withdrawn in 3 hours on 2026-12-11). Its agent step going again (checks failed) makes it work again.
export function checkingRuns(db) {
  const ids = db.checkingRuns();
  for (const r of db.runsIn('running')) {
    if (ids.has(r.id)) continue;
    const rb = db.runbookOf(r.id);
    if (!Array.isArray(rb?.steps)) continue;
    if (db.pr(r.id) === null && !db.runSteps(r.id).some(s => s.state === 'running' && opensPull(rb, s.id))) continue;
    if (!db.runSteps(r.id).some(s => (s.state === 'running' || s.state === 'redo') && isAgentStep(rb, s.id))) ids.add(r.id);
  }
  return ids;
}

const isAgentStep = (rb, id) => Array.isArray(rb?.steps) && rb.steps.some(s => s.kind === 'agent' && String(id).endsWith(`${rb.id}/${s.id}`));

// The steps of an older runbook between the agent and the merge wait do nothing now (src/steps.mjs), so they hold no slot.
const opensPull = (rb, id) => Array.isArray(rb?.steps) && rb.steps.some(s => ['github.push', 'github.pr.open', 'github.pr.merge'].includes(s.run) && String(id).endsWith(`${rb.id}/${s.id}`));

const isWorkStep = (rb, id) => Array.isArray(rb?.steps) && !opensPull(rb, id) && rb.steps.some(s => s.kind !== 'wait' && String(id).endsWith(`${rb.id}/${s.id}`));

// Does a waiting run go back to work that holds a slot once it goes on? The same rule as checkingRuns: a redo (no step left
// to wait on), a retry of an agent step, or a retry of another work step before the pull request, but for the step that opens it
// (opensPull). A wait step (a check, merge
// or pull-request wait, or its transient retry), or a step of a runbook the run did not keep, only re-checks and goes on at its
// due time, slot or no slot: gating it on a free slot left its retry with no timer while the slots were full.
export function resumesIntoWork(db, r, held = db.waitingStep(r.id)) {
  if (!held) return true;
  const rb = db.runbookOf(r.id);
  return isAgentStep(rb, held.id) || (db.pr(r.id) === null && isWorkStep(rb, held.id));
}

// Is a run's agent work over: every agent step of the runbook it kept is done? Its last code steps only finish that work (a review's
// apply judges its lines and files its children, a build pushes): withdrawn there, done work was thrown away and the review read as
// withdrawn (live, 2026-12-12: each review that filed a child outcome). A redo sends its agent step back, and it counts as work again.
export function agentDone(db, r) {
  const rb = db.runbookOf(r.id);
  const agents = Array.isArray(rb?.steps) ? rb.steps.filter(s => s.kind === 'agent') : [];
  const steps = agents.length ? db.runSteps(r.id) : [];
  return agents.length > 0 && agents.every(a => steps.some(s => s.state === 'done' && String(s.id).endsWith(`${rb.id}/${a.id}`)));
}

// A waiting run goes back to work that holds a slot only into a free slot, like a new start: the start plan, which counts every
// working run, must pick its ticket ahead of the ready tickets. It never displaces a running build, so a wake, a retry or a redo
// withdraws nothing (live, 2026-12-12: a review sent back to its apply step resumed into the slot a build had just started in, and
// the fresh plan withdrew that build 18 s later).
// alone: only the running work counts, no ready ticket competes. A run held by a machine-wide fault stops every start (the controller's
// outage), so the ready tickets ranked above it could never take the slot it was refused: its retry waited for ever (live,
// 2026-12-19: a git fetch fault held a build, and the engine started nothing for 45 minutes).
// A side job (its ticket's job) asks for no slot.
// L.seat and L.holds give the free places and the place the waiting run holds (planState).
export function fits(db, L, ticket, { alone = false } = {}) {
  return planState(db, L, { resuming: new Set([ticket]), alone, lean: true }).picks.some(p => p.ticket.id === ticket);
}

// The runs that hold a slot: running, except a run that only re-checks a wait. The planner, the withdraw check and the
// API all count slots from this one list.
export function workingRuns(db) {
  const checking = checkingRuns(db);
  return db.runsIn('running').filter(r => !checking.has(r.id));
}

// The side jobs at work on this machine (src/job-kinds.mjs). They hold no slot, so `usage` leaves them out, and the setting
// `sideJobs` limits them. One whose stop has not ended still runs here, and so does one that went on into work and has not marked its
// step yet (GOES). One on another machine counts there.
export const GOES = 'cell:goes:'; // cell:goes:<run id>: the run went on into work and its job has not marked its step yet (src/place.mjs goOn)
export function sideRuns(db) {
  const runs = [...workingRuns(db), ...db.runsIn('cancelling'), ...db.runsIn('running').filter(r => db.kv(`${GOES}${r.id}`) !== null)];
  return [...new Map(runs.filter(r => SIDE_JOBS.has(r.job) && !isAway(db, r.id)).map(r => [r.id, r])).values()];
}
export const sideRoom = (db, limit) => Math.max(0, limit - sideRuns(db).length);
// The runs that run only here (HERE_JOBS) that went on into work and have not marked their step yet: they hold their slot already.
const goingHere = db => db.runsIn('running').filter(r => HERE_JOBS.has(r.job) && db.kv(`${GOES}${r.id}`) !== null);
const SIDE_NEXT = 'it needs no slot, and starts at the next pass';

export function usage(db, L, B = board(db, L), runs = workingRuns(db)) {
  const used = Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, 0]));
  for (const r of runs) {
    if (SIDE_JOBS.has(r.job)) continue;
    const t = db.ticket(r.ticket);
    const at = (t && B.route(t)) ?? r.lane;
    if (at in used) used[at]++;
  }
  return used;
}

export function plan(db, L, held) {
  return planState(db, L, { held, picksOnly: true }).picks;
}

export function inMode(L, m) {
  const only = xs => xs.map(l => (modeOf(l) === m ? l : { ...l, slots: 0 }));
  return { ...L, lanes: only(L.lanes), pools: only(L.pools) };
}

// held: the repositories whose clone has a git fault (src/error-kind.mjs isRepoFault); their tickets start nothing new.
export function schedule(db, L, { paused = false, busy = false, held } = {}) {
  return paused || busy ? [] : plan(db, inMode(L, 'live'), held);
}
// The same plan with the tickets it placed and the restart rule refused (src/restart-gate.mjs): { picks, refused }, refused by ticket id.
export function scheduled(db, L, { paused = false, busy = false, held } = {}) {
  if (paused || busy) return { picks: [], refused: new Map(), passed: [] };
  const { picks, refused, passed, ready } = planState(db, inMode(L, 'live'), { held, picksOnly: true });
  // waitingReviews: the reviews the plan did not start, in the order it starts them (the list of the ticket line, src/here-wait.mjs).
  const taken = new Set(picks.map(p => p.ticket.id));
  return { picks, refused, passed: [...passed.keys()], waitingReviews: ready.filter(t => HERE_JOBS.has(t.job) && !taken.has(t.id) && !refused.has(t.id)) }; // passed: ready tickets with no free place of their kind, which wait for a slot
}

// The builds that should run now if nothing ran: every working build competes again with every ready ticket. A build that is not
// picked should stop; at a tie the build that already runs wins. A build whose ticket the tracker closed keeps its slot only when it
// already has a pull request (it finishes its last steps); with none it is stopped like a cancelled one.
// Only a change of order or slots withdraws a build: a waiting run holds no slot here (it goes on only into a free slot: fits), a
// filing or report run is an outcome's side work that holds no planned slot, and an outcome's review that is not running waits for
// a free slot. Each of these used to withdraw running builds when it woke, resumed or became ready (live, 2026-12-12).
// The local slots a free local slot goes to first: the picks of the start plan that are urgent and run only here. A run that goes on
// and is not urgent leaves them to these tickets; at equal priority the run that goes on keeps its turn. Returns { urgent, count }.
export function hereFirst(db, L, { held } = {}) {
  const { picks, urgent } = planState(db, inMode(L, 'live'), { held, picksOnly: true });
  return { urgent, count: L.seat ? picks.filter(p => !p.over && !p.side && urgent.has(p.ticket.id) && L.seat.only(p.ticket)).length : 0 };
}

export function idealPlan(db, L) {
  return planState(db, L, { fresh: true, picksOnly: true });
}
export function ideal(db, L) {
  return idealPlan(db, L).picks;
}

// The blocker memos of the board view read tickets and the fault-fix flags; a flag changes with no ticket write, so they are dropped with it.
function forgetOnFlags(db, view) {
  const sig = JSON.stringify([...db.kvPrefixed('faultfree:')]);
  if (view.flagSig !== sig) { view.flagSig = sig; delete view.behind; delete view.blocks; delete view.cross; }
  return true;
}

// What holdReason reads for many tickets at once, read once: every ticket by id, each ticket's children, the open questions,
// watches, fix outcomes, billed repositories and a stop-sign memo. Without it each ticket's reason queries the database again
// and walks the stop-sign links from scratch, which on a full board keeps the engine busy enough to starve its tick.
// The context of the board's own list is built once for each change of the database and every caller gets a copy of it: a tick makes four
// plan passes and each one asked for the same reads again.
export function holdContext(db, all = db.tickets()) {
  const shared = db.viewMemo && db.board && all === db.tickets();
  return shared ? { ...db.viewMemo('holdContext', ['tickets', 'lines', 'runs~', ...PLACE_ENTRIES], () => buildHoldContext(db, all)), tracker: db.tracker?.() ?? null } : buildHoldContext(db, all);
}
function buildHoldContext(db, all) {
  const view = db.board && all === db.tickets() ? db.board() : null; // the board view of this change, when the list is the board's
  const ctx = { byId: view?.byId ?? new Map(all.map(t => [t.id, t])), asked: new Set(db.workQuestionIds()), watched: db.watched(),
    // The stop-sign and finished-blocker memos read tickets only, so the board view keeps them until a ticket changes.
    signs: view ? (view.signs ??= new Map()) : new Map(), ...(view && forgetOnFlags(db, view) && { behind: (view.behind ??= new Map()), blocks: (view.blocks ??= new Map()), cross: (view.cross ??= new Map()) }) };
  const billedRepos = [...new Set(db.keyed('billing:').map(a => a.body.repo ?? ''))];
  ctx.billed = new Set(billedRepos.filter(r => billingHold(db, r)));
  ctx.noRepo = new Set(db.keyed('norepo:').map(e => e.ticket));
  ctx.unknown = new Map(db.keyed('unknownrepo:').map(e => [e.key, e.body.text]));
  ctx.tracker = db.tracker?.() ?? null;
  ctx.judged = db.recordedTickets(true); // the restart rule judges only a ticket whose run the engine withdrew (src/restart-gate.mjs)
  ctx.kids = view?.kids ?? new Map();
  if (!view) for (const t of all) if (t.parent) { if (!ctx.kids.has(t.parent)) ctx.kids.set(t.parent, []); ctx.kids.get(t.parent).push(t); }
  return ctx;
}

// What a change of the board settles once for every plan built from it: the memos of the plans of one change (a write to a table the plan reads) are kept in one map. planBuilds counts the shared bases built (a test reads it).
// The tables the shared parts of a plan read: a write to the others (a slot wait mark, a count, an event) leaves them as they were.
// Of the entries only these parts are read (src/db.mjs partOf: by kind, or by the start of the key), so a note, a status or a proof on one
// ticket keeps the plan. A new read of an entry in a hold, a plan or a waiting reason adds its part here
// (tests/list-kept-over-notes.test.mjs writes every kind of entry and compares with a board read from scratch).
export const PLACE_ENTRIES = ['entries:question', 'entries:answer', 'entries#settled', 'entries:stage', 'entries:stopped', 'entries:instruction',
  'entries#n', 'entries#stale', 'entries#look', 'entries#billing', 'entries#norepo', 'entries#unknownrepo', 'entries#faultheld'];
const PLAN_TABLES = ['tickets', 'outcomes', 'lines', 'runs~', 'steps~', ...PLACE_ENTRIES, 'question_views', 'reports'];
const BASE_TABLES = PLAN_TABLES.filter(x => x !== 'steps~'); // the shared base reads a step only through the runs that check (baseSig)
const HOLD_TABLES = [...PLAN_TABLES, 'intake']; // the marks of a run's place and wait (kv) are read by a hold, not by the shared parts
const planMemos = new WeakMap();
export const planBuilds = { n: 0, scanned: 0, ordered: 0 }; // n: shared bases built; scanned: tickets the ready lists of all asks went over; ordered: tickets the ready lists put in order
export const planHoldBuilds = { n: 0 }; // holds worked out for the plan (a test reads it)
const planMemo = (db, key, build, tables = PLAN_TABLES) => {
  if (!db.viewMemo) return build();
  const stamp = db.viewMemo(`planStamp:${tables.length}`, tables, () => ({}));
  let m = planMemos.get(stamp);
  if (!m) planMemos.set(stamp, m = new Map());
  if (!m.has(key)) m.set(key, build());
  return m.get(key);
};
// A hold may end by time alone (a watch's date), so the holds are kept for one second of the clock.
const timed = (db, key) => `${key}:${Math.floor((db.now?.() ?? Date.now()) / 1000)}`;
// The hold of a ticket as the plan reads it, kept for the change: a plan asks it for every ticket, and each ask reads the entries again.
// A run that goes on is asked as a ready ticket (stage 'ready'), any other as it stands.
export const readyHold = (db, t) => planMemo(db, timed(db, `ready:${t.id}`), () => holdReason(db, { ...t, stage: 'ready' }, holdContext(db)), HOLD_TABLES);

// The holds the plan asked, kept for the board. Dropped whole when a table the shared parts read changes (tickets, lines, entries, marks);
// a write to a run or a step drops the holds of its ticket and of the outcomes above it, found by the change columns of those tables.
const GLOBAL_TABLES = [...PLAN_TABLES.filter(x => x !== 'runs~' && x !== 'steps~')];
const holdCaches = new WeakMap();
function holdCache(db) {
  const sec = Math.floor((db.now?.() ?? Date.now()) / 1000);
  if (!db.viewMemo || !db.changesAfter) return { map: new Map(), sec, version: NaN };
  return planMemo(db, `holdSync:${sec}`, () => {
    const g = db.viewMemo('holdGlobal', GLOBAL_TABLES, () => ({}));
    let c = holdCaches.get(db);
    const top = { runs: db.topChange('runs'), steps: db.topChange('steps') };
    if (!c || c.g !== g) holdCaches.set(db, c = { g, map: new Map(), version: (c?.version ?? 0) + 1, ...top });
    else {
      const touched = new Set(db.changesAfter('runs', c.runs).map(r => r.ticket));
      if (top.steps > c.steps) for (const { ticket } of db.raw.prepare('SELECT DISTINCT r.ticket FROM steps s JOIN runs r ON r.id = s.run WHERE s.change > ?').all(c.steps)) touched.add(ticket);
      Object.assign(c, top);
      if (touched.size) { c.version++; for (const [k, e] of c.map) if (e.apps) c.map.delete(k); } // a hold for an app reads the runs of other tickets
      for (const id of touched) for (let a = db.ticket(id), n = 0; a && n < 50; a = a.parent ? db.ticket(a.parent) : null, n++) { c.map.delete(`t:${a.id}`); c.map.delete(`r:${a.id}`); }
    }
    return { map: c.map, sec, version: c.version };
  }, HOLD_TABLES);
}

// The parts of a plan that are the same for every run that asks it: the tickets, their holds, the urgent set, the order of the lanes
// and the slots in use. inc: the tickets that count as going on (they lift Urgent as a run that goes on does).
function baseOf(db, L, fresh, inc) {
  planBuilds.n++;
  const working = workingRuns(db);
  // A withdrawn run holds its slot in the start plan until its job has ended (cancelling): its slot given at once ran two jobs in a
  // one-slot lane (live, 2026-12-12).
  // A run that runs only here keeps its slot in the withdraw plan too: no change of order stops it, and it never competes again.
  const here = [...working, ...goingHere(db)].filter(r => HERE_JOBS.has(r.job));
  const held = fresh ? [...working.filter(r => db.ticket(r.ticket)?.stage === 'done' && db.pr(r.id) !== null), ...here] : [...working, ...here, ...db.runsIn('cancelling')];
  const running = [...new Map(held.filter(r => !SIDE_JOBS.has(r.job)).map(r => [r.id, r])).values()];
  if (fresh) inc = new Set([...working, ...db.runsIn('interrupted')].filter(r => !SIDE_JOBS.has(r.job) && !HERE_JOBS.has(r.job)).map(r => r.ticket).filter(id => LIVE_STAGES.includes(db.ticket(id)?.stage)));
  const busy = new Set(db.openRuns().map(r => r.ticket));
  const all = db.tickets();
  const ctx = holdContext(db, all);
  ctx.gate = 'plan';
  // An open Urgent ticket's open blockers, and theirs, rank as Urgent too: the hold that keeps it waiting lifts first. So does its parent.
  // An outcome that is Urgent because a person marked it, or because it holds back an Urgent ticket (`source`), also lifts its open
  // work children and their blockers. One that is Urgent only because a child is Urgent does not lift its other children.
  const urgent = new Set(), source = new Set();
  const B = board(db, L, all);
  const lift = (t, src = false) => {
    if (!t || settled(t)) return;
    urgent.add(t.id);
    if (!src || source.has(t.id)) return;
    source.add(t.id);
    for (const b of t.blockers ?? []) lift(ctx.byId.get(b), true);
    for (const k of ctx.kids.get(t.id) ?? []) if (!isGate(k)) lift(k, true);
  };
  const up = t => { if (!t || settled(t) || up.seen.has(t.id)) return; up.seen.add(t.id); urgent.add(t.id); for (const b of t.blockers ?? []) lift(ctx.byId.get(b), true); up(ctx.byId.get(t.parent)); };
  up.seen = new Set();
  for (const t of all) if (urgentCounts(B, L, t, busy.has(t.id) || inc.has(t.id))) lift(t, true);
  for (const id of [...urgent]) up(ctx.byId.get(ctx.byId.get(id)?.parent));
  for (const id of [...urgent]) up(ctx.byId.get(ctx.byId.get(id)?.parent)); // parents of tickets the first pass lifted
  const cap = Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, x.slots]));
  const used = usage(db, L, B, running);
  // Lanes by outcomes keep their rank (a higher lane goes first: src/lanes.mjs ranked) and their minimum (a lane below it goes first).
  const rank = Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, x.rank ?? 0]));
  const byOrder = L.lanes.some(l => l.byOrder), pooled = new Set(L.pools.map(p => p.id));
  const streamRank = t => { const at = B.route(t); return rank[byOrder && pooled.has(at) ? B.place.get(outcomeKey(t))?.lane : at] ?? 0; };
  const min = Object.fromEntries([...L.lanes, ...L.pools].map(x => [x.id, x.min ?? 0]));
  // A ticket that holds up work in a higher lane borrows that lane's rank, so a blocker never starves in a slow lane.
  const lent = new Map();
  const lend = (t, r) => { for (const b of t.blockers ?? []) { const bt = ctx.byId.get(b); if (bt && !settled(bt) && !(lent.get(b) >= r)) { lent.set(b, r); lend(bt, r); } } };
  for (const t of all) if (!settled(t) && B.route(t)) lend(t, streamRank(t));
  const rankOf = t => Math.max(streamRank(t), lent.get(t.id) ?? -Infinity); // the one rank the start plan and the forecast sort by
  return { running, inc, busy, all, ctx, urgent, B, cap, used, rankOf, min, lent };
}

// The start order the Home forecast reads: Urgent (with its lifted blockers and parents), then the lane's rank (a blocker borrows the
// rank of the work it holds up), then the outcome's turn. The same rule the start plan sorts by, so the forecast cannot drift from it.
export function startOrder(db, L) {
  const { urgent, B, rankOf, inc } = planMemo(db, `base:${JSON.stringify([L.lanes, L.pools])}`, () => baseOf(db, L, false, new Set()));
  const turn = byTurn(B, inc);
  return (a, b) => urgent.has(b.id) - urgent.has(a.id) || rankOf(b) - rankOf(a) || turn(a, b);
}

// resuming: the tickets of waiting runs that ask the start plan for a free slot (fits); they compete like running work.
// L.off: the tickets whose run is on a burst cell (src/place.mjs onCells). Such a run is on Railway: it holds a slot of its lane and
// none of the machine total, in the start plan and in the withdraw plan alike. L.extra: the burst cells a new run may still take.
// A pick made once the total is full takes one of them and is marked `over`: it may start only on a burst cell.
// L.seat: the free places of this pass (src/place.mjs seats). A ticket that waits to start is asked for a place before it takes
// a slot; with none it is passed over (`passed`: true when it may go to the other machine, false when it runs only here), it uses
// no slot, and the next ticket that has a place is picked. The order among the tickets that can start stays as it is. The
// withdraw plan passes over the same tickets, so a build that started past one is not stopped for it: there only a ticket
// that cannot go to the other machine is asked, and every other ready ticket competes for the total as before.
// The shared base is built once for each change of the board (planMemo), so the plans of ten waiting runs read the tickets and their
// holds once. A run that goes on counts as Urgent through its open run (busy) in every plan; a ticket with no open run that would lift
// Urgent only as a run that goes on gets a base of its own.
// The runs that check are the one thing the shared base reads of the steps: a step write that leaves them as they are keeps the base.
const baseSig = db => [...checkingRuns(db)].sort().join(',');
function planState(db, L, { fresh = false, resuming = new Set(), alone = false, held = new Set(), lean = false, picksOnly = false } = {}) {
  let base;
  const sig = baseSig(db);
  if (fresh) base = planMemo(db, `fresh:${sig}:${JSON.stringify([L.lanes, L.pools])}`, () => baseOf(db, L, true, new Set()), BASE_TABLES);
  else {
    base = planMemo(db, `base:${sig}:${JSON.stringify([L.lanes, L.pools])}`, () => baseOf(db, L, false, new Set()), BASE_TABLES);
    if ([...resuming].some(id => { const t = base.ctx.byId.get(id); return t && !base.busy.has(id) && urgentCounts(base.B, L, t, true) !== urgentCounts(base.B, L, t, false); })) base = baseOf(db, L, false, resuming);
  }
  const inc = fresh ? base.inc : resuming, { busy, all, B, cap, rankOf, min, running } = base, urgent = base.urgent;
  const ctx = base.ctx, used = { ...base.used };
  // The hold of each ticket is read once for the change of the board; a run that goes on is asked as a ready ticket.
  // The hold of each ticket is kept across changes of the board and dropped by the change columns of the tables (holdCache): a step
  // write recomputes the ticket it touches, not every ticket. A run that goes on is asked as a ready ticket.
  const { map: holds, sec: clock, version } = holdCache(db);
  // A done ticket whose run goes on with an open pull request (its landing was sent back) is asked as an open one: the tracker's Done holds nothing of it.
  const landing = t => { const r = t.stage === 'done' && db.runsIn('waiting').find(x => x.ticket === t.id); return !!r && db.pr(r.id) !== null; };
  const holdOf = (t, goes) => {
    const k = `${goes ? 'r' : 't'}:${t.id}`, e = holds.get(k);
    if (e && (!e.timed || e.sec === clock)) return e.hold;
    planHoldBuilds.n++;
    const hold = holdReason(db, goes ? { ...t, stage: 'ready', ...(landing(t) && { intent: 'open' }) } : t, ctx);
    // A hold may end by time alone (a watch's date), and an outcome's holds read its children: those are asked again each second.
    holds.set(k, { hold, sec: clock, timed: hold?.code === 'watch' || (ctx.kids.get(t.id)?.length ?? 0) > 0, apps: changeApps(t.body).length > 0 });
    return hold;
  };
  // A finished ticket is asked only when it goes on (inc): most of a board is finished, and each waiting run asks for a plan.
  const live = base.live ??= all.filter(t => !settled(t));
  const asked = [...inc].some(id => { const t = base.ctx.byId.get(id); return t && settled(t); }) ? all : live;
  const can = t => (inc.has(t.id) ? holdOf(t, true) === null : !settled(t) && !busy.has(t.id) && holdOf(t, false) === null); // a finished ticket is held by its stage: no hold is built for it
  // The tickets with no open run that nothing holds, read once for the change and the second (a hold may end by time): a plan that asks for
  // one run's slot reads these and the tickets that go on, not every open ticket again (live, 2026-12-26: 142 waiting runs, one core half used).
  const sec = Math.floor((db.now?.() ?? Date.now()) / 1000);
  const open = () => { if (base.open?.sec !== sec || base.open.version !== version) base.open = { sec, version, list: live.filter(t => !busy.has(t.id) && holdOf(t, false) === null && B.route(t) && !B.unplaced(t)) }; return base.open.list; };
  // A start plan that reads picks only (lean, picksOnly) with no lane that has a free slot can pick only a side job, and one with no lane
  // slot at all can pick none: it goes over those and not over every ticket of the board.
  const quick = lean || picksOnly, anyFree = Object.keys(cap).some(k => used[k] < cap[k]), anyCap = Object.keys(cap).some(k => cap[k] > 0);
  const sideOnly = quick && !anyFree && !resuming.size;
  const pool = sideOnly ? (anyCap ? live.filter(t => (SIDE_JOBS.has(t.job) || (HERE_JOBS.has(t.job) && !inc.has(t.id))) && !busy.has(t.id) && holdOf(t, false) === null && B.route(t) && !B.unplaced(t)) : []) : fresh ? asked : [...new Map([...[...inc].map(id => ctx.byId.get(id)).filter(t => t && asked.includes(t)), ...(alone ? [] : open())].map(t => [t.id, t])).values()];
  const turn = byTurn(B, inc);
  const seat = L.seat;
  // Two tickets that each hold a waiting run take their slot in the order of the walk over waiting runs (slotOrder), so the plan that
  // asks for the slot (fits) and the walk agree: finished work does not stand behind a younger build.
  const waitRun = planMemo(db, 'waitRun', () => new Map(db.runsIn('waiting').map(r => [r.ticket, r])), HOLD_TABLES), bySlot = slotOrder(db);
  // A waiting run that keeps its place here ranks with the tickets that run only here: it is not passed over by a new build of that kind.
  const stays = t => (seat.only(t) || (inc.has(t.id) && L.holds?.get(t.id) === homeKey()) ? 1 : 0);
  // A run started again to land its finished change goes before all new work: that turn is short, and the change is already built.
  const landsNow = new Set([...inc].filter(id => waitRun.has(id) && mayLand(db, waitRun.get(id).id)));
  // A run that goes on in the place it keeps here stands before every ready ticket that is not more urgent: the start pass leaves the free
  // local slot to it, so the plan that asks for the slot must give it too. Placed by its stream's rank it was refused behind the same ready
  // tickets that left it the slot, and 2 free slots stayed empty while 10 runs waited (live, 2026-12-24).
  const keepsHere = t => (inc.has(t.id) && L.holds?.get(t.id) === homeKey() ? 1 : 0);
  // Lanes by outcomes share the machine total, so their slots may add up to more: then the total caps the sum.
  const shared = (L.total ?? Infinity) < Object.values(cap).reduce((n, x) => n + x, 0);
  const off = L.off ?? new Set();
  let room = shared ? L.total + (L.spare ?? 0) - Object.values(off.size ? usage(db, L, B, running.filter(r => !off.has(r.ticket))) : used).reduce((n, x) => n + x, 0) : Infinity;
  let extra = shared ? L.extra ?? 0 : 0;
  // lean (an ask for one run's slot reads picks only; picksOnly: the start plans read picks, refused and passed, never the ready list): a ticket that no pick can take is left out before the sort. A non-side ticket picks only
  // in a lane with a free slot (used < cap) and, with the total full and no burst cell left, only on a burst cell (off). Slots in use only grow
  // and room and extra only fall in the loops, so a ticket they would skip now they skip then too; the side jobs stay.
  const mayPickNow = !(lean || picksOnly) ? () => true : t => { const at = B.route(t); return SIDE_JOBS.has(t.job) || (used[at] < cap[at] && (room > 0 || extra > 0 || off.has(t.id))); };
  // An outcome's review that no slot takes stays in the ready list, so the order it waits in is the order the plan starts it in; the loops below skip it as before.
  // One review may start above the heat limit (src/place.mjs aboveCap), so heat's full total does not lift it out of the plan.
  const hotOk = t => HERE_JOBS.has(t.job) && !inc.has(t.id) && !!seat?.above?.(t);
  const lifted = new Set(pool.filter(t => HERE_JOBS.has(t.job) && !inc.has(t.id) && !mayPickNow(t) && !hotOk(t)).map(t => t.id));
  const mayPick = t => lifted.has(t.id) || mayPickNow(t) || hotOk(t);
  planBuilds.scanned += pool.length;
  // The withdraw plan picks no new review: one that waits stops no running work.
  const ready = pool.filter(t => !(fresh && HERE_JOBS.has(t.job) && !inc.has(t.id)) && mayPick(t) && (!alone || inc.has(t.id)) && can(t) && B.route(t) && !(held.has(t.repo ?? '') && !inc.has(t.id) && !busy.has(t.id)) && (inc.has(t.id) || busy.has(t.id) || !B.unplaced(t)) && !(fresh && !inc.has(t.id) && ctx.kids.has(t.id))).sort((a, b) => landsNow.has(b.id) - landsNow.has(a.id) || urgent.has(b.id) - urgent.has(a.id) || keepsHere(b) - keepsHere(a) || rankOf(b) - rankOf(a) || (seat ? stays(b) - stays(a) : 0) || (waitRun.has(a.id) && waitRun.has(b.id) ? bySlot(waitRun.get(a.id), waitRun.get(b.id)) : 0) || turn(a, b));
  planBuilds.ordered += ready.length;
  // A ticket that runs only here (an outcome's review) takes the next free slot of its work stream before a new build of that stream.
  // It passes no ticket that goes on, none that is more urgent and none whose rank is higher.
  const onlyHereJob = t => HERE_JOBS.has(t.job) && !inc.has(t.id);
  for (const h of ready.filter(onlyHereJob)) {
    const at = B.route(h), i = ready.findIndex(t => !inc.has(t.id) && !HERE_JOBS.has(t.job) && B.route(t) === at && urgent.has(t.id) <= urgent.has(h.id) && rankOf(t) <= rankOf(h));
    const from = ready.indexOf(h);
    if (i >= 0 && i < from) ready.splice(i, 0, ...ready.splice(from, 1));
  }
  // The work streams where something that runs only here waits for a slot (L.waitingHere: a proof check or a run that goes on,
  // src/controller.mjs; and a review this plan gave no place): a new build leaves it one slot of the stream.
  const waits = new Set(L.waitingHere ?? []);
  const left = (t, at) => (waits.has(at) && !inc.has(t.id) && !HERE_JOBS.has(t.job) ? 1 : 0);
  const picks = [], taken = new Set(), passed = new Map(), refused = new Map();
  // A ticket whose job is a side job takes no slot of its lane or of the total and no place of a machine: it is picked at once, in the
  // same order. A lane or pool with no slot still starts nothing.
  for (const t of ready) {
    const at = B.route(t);
    if (!SIDE_JOBS.has(t.job)) continue;
    if (!(cap[at] > 0)) continue;
    if (!inc.has(t.id) && !busy.has(t.id) && ctx.judged.has(t.id)) { const hold = restartHold(db, t, sideStart(cap[at])); if (hold) { refused.set(t.id, { code: 'unchanged', ...hold }); continue; } }
    if (seat && !inc.has(t.id) && !seat(t)) { passed.set(t.id, false); continue; }
    picks.push({ ticket: t, lane: at, side: true });
  }
  // An Urgent ticket takes a free slot of its lane in the first pass, before any lane's minimum.
  for (const below of [(at, t) => used[at] + left(t, at) < (urgent.has(t.id) || landsNow.has(t.id) ? cap[at] : Math.min(min[at], cap[at])), (at, t) => used[at] + left(t, at) < cap[at]]) for (const t of ready) {
    if (SIDE_JOBS.has(t.job) || lifted.has(t.id)) continue;
    const at = B.route(t);
    const away = off.has(t.id), over = !away && room <= 0;
    // A review never runs on a burst cell: with the machine total full it waits, unless heat is what fills it and no review or proof check
    // works here: then one review may start above the heat limit (src/place.mjs aboveCap), and it takes nothing of the burst extra.
    const hot = over && onlyHereJob(t) && !!seat?.above?.(t);
    if (over && onlyHereJob(t) && used[at] < cap[at] && !hot) waits.add(at);
    if ((over && extra <= 0 && !hot) || taken.has(t.id) || passed.has(t.id) || refused.has(t.id) || !below(at, t)) continue;
    // The plan places it: a ticket that has run before and has had no change since is refused here, takes no slot, and is reported once.
    if (!inc.has(t.id) && !busy.has(t.id) && ctx.judged.has(t.id)) { const hold = restartHold(db, t, { side: [...OWN_CLOCK], cap: cap[at], placed: true, holding: new Set(running.map(r => r.id)), elsewhere: on => (on.includes(THIS_MACHINE) ? (seat?.far(t) ? (seat.free?.remote ?? 0) > 0 : !!seat && !seat.only(t)) : (seat?.free?.local ?? 0) > 0) }); if (hold) { refused.set(t.id, { code: 'unchanged', ...hold }); continue; } }
    // A waiting run that goes on (L.holds: ticket -> the far key | the home key) is asked for the place it holds: a run placed on the
    // other machine needs a slot there, one that stays here needs one here.
    // Two starts of one tick are ordered too: a ticket whose changes touch an app that a ticket picked earlier in this plan changes waits for the next tick.
    const mine = changeApps(t.body);
    if (mine.length && picks.some(p => !p.side && appBlocker(t.id, mine, [{ ticket: p.ticket.id, apps: changeApps(p.ticket.body) }]))) continue;
    const held1 = inc.has(t.id) ? L.holds?.get(t.id) : undefined;
    const where = !seat || away || (fresh && seat.far(t)) ? 'any' : inc.has(t.id) ? (held1 ? seat.hold(held1, over) : 'any') : seat(t, over);
    if (!where) { passed.set(t.id, !!seat.far(t)); if (onlyHereJob(t) && seat.hereLimit !== 0) waits.add(at); continue; }
    picks.push({ ticket: t, lane: at, ...(over && { over }) }); used[at]++; taken.add(t.id);
    if (hot) { /* above the heat limit: no slot of the total and no extra */ } else if (over) extra--; else if (!away && !hostOf(where)?.cells) room--; // a burst cell is on Railway: it takes no slot of the total
  }
  return { picks, ready, B, cap, used, passed, urgent, refused };
}

// What the restart rule reads for a side job: it waits for no slot, so no run that holds one and no hot machine holds it back.
export const sideStart = cap => ({ side: [...OWN_CLOCK], cap, placed: true, holding: new Set(), elsewhere: () => true });

const nth = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// What a waiting ticket waits for, read from what ends its waiting step's wait (src/until.mjs), so the card never reads only "stage is
// waiting" (live 2026-12-19 and 2026-12-20). The step's other fields only give the words: a run waiting at the merged step names its pull
// request and whether checks still run; a run that joined another ticket's question names that ticket; a fault names its words; a release
// wait names the tool and version.
// What a run that goes back into work waits for: a free slot. One that must run on this machine (a step that rewrites its branch,
// a step the other machine could not run) says so, why, and which tickets hold the local slots now.
// The time a run first found no free slot is kept with it (`slotwait:<run>`), so an engine restart keeps its place in line. A new run
// of a withdrawn ticket has a new id and starts its own wait.
export const SLOT_WAIT = 'slotwait:';
// A run placed on the other machine that finds it held for load and no place here: the hold's reason, kept for the board (src/controller.mjs placedBack).
export const FAR_HELD = 'farheld:';
export const markSlotWait = (db, id) => { if (db.kv(`${SLOT_WAIT}${id}`) === null) db.kv(`${SLOT_WAIT}${id}`, db.now()); };
// A run held for its own retry or recheck time (waitAt, src/controller.mjs) waits for that time, not for a slot: its old mark goes, and its
// clock starts again at the first pass that finds it due and without a slot. Without this a run held for hours showed as waited for hours the moment it fell due.
export const clearHeldSlotWaits = (db, heldNow) => { for (const r of db.runsIn('waiting')) if (db.kv(`${SLOT_WAIT}${r.id}`) !== null && heldNow(r)) db.kvDelete(`${SLOT_WAIT}${r.id}`); };
const waitedSince = (db, r) => { const v = db.kv(`${SLOT_WAIT}${r.id}`); return v === null ? Infinity : Number(v); };

// The order in which waiting runs take a slot: a run started again to land its finished change first (src/landing.mjs), then Urgent, then a run that keeps its cell before one placed again,
// then a run whose change is already built (agent work done) before one that must still build, then the run that waited longest for
// a slot (a run not yet found without one counts as waiting from now), then the older run.
// Each answer about a run is read once for the order, at the first comparison that asks it: a sort asks each run many times. It stays
// read at first ask only, because cellGone reads the cells it asks about.
export const slotOrder = db => {
  const once = read => { const seen = new Map(); return r => { let v = seen.get(r.id); if (v === undefined) seen.set(r.id, v = read(r)); return v; }; };
  const lands = once(r => mayLand(db, r.id)), urgent = once(r => db.ticket(r.ticket)?.priority === 1), gone = once(r => cellGone(db, r.id)), built = once(r => agentDone(db, r)), since = once(r => waitedSince(db, r));
  return (a, b) => lands(b) - lands(a)
    || urgent(b) - urgent(a)
    || gone(a) - gone(b)
    || built(b) - built(a)
    || since(a) - since(b) || a.started - b.started || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};

// "2nd of 3 runs that wait for this machine, 12 min", for a run that found no free slot; '' for one that has not.
function slotPlace(db, r) {
  if (db.kv(`${SLOT_WAIT}${r.id}`) === null) return '';
  const line = db.runsIn('waiting').filter(x => db.kv(`${SLOT_WAIT}${x.id}`) !== null).sort(slotOrder(db));
  const minutes = Math.max(0, Math.round((db.now() - waitedSince(db, r)) / 60_000));
  return ` (${nth(line.findIndex(x => x.id === r.id) + 1)} of ${plural(line.length, 'run')} waiting for this machine, waited ${plural(minutes, 'minute')})`;
}

const said = (code, text, on) => ({ code, text, ...(on && { on: [on] }) });
// A step held by a failed launch: the other machine or a cell refused the job (adapters/agent/remote.mjs), so no slot is the cause.
const LAUNCH_WORDS = /took no job|^\[cell\]/;
const isLaunchFault = o => o.launch === true || LAUNCH_WORDS.test(String(o.failure?.error ?? o.error ?? ''));
function slotWhy(db, r, t, need) {
  if (SIDE_JOBS.has(r.job)) return said('line', SIDE_NEXT);
  if (db.kv(`${FAR_HELD}${r.id}`) === 'load' && keyHolding(db.kv(`${PLACE}${r.id}`)) === farKey()) return said('slots-full', 'waits for the other machine: it is held for load, so no new run goes there, and no slot is free here or on Railway');
  // A run that failed on a place waits for the next one by the rule, with the reason of that failure (src/place.mjs placeWhy).
  const place = slotPlace(db, r);
  if (HERE_JOBS.has(r.job) && !isAway(db, r.id)) return said('slots-full', `waits for a free slot on this machine and in its work stream to go on${place}`);
  if (!need || isAway(db, r.id)) return said('slots-full', `waits for a free slot to go on${place}`);
  return said('work-elsewhere', `${need}${place}`);
}

// What a wait that ended on a gone thing says (output.moot). A pull request is never named by its number: the web app reads that as a
// merge still under way.
function mootWords({ thing, why }) {
  if (thing?.type !== 'pull-request') return `${why}, waiting for the engine to go on`;
  if (/ is merged$/.test(why)) return 'pull request merged, waiting for the engine to finish it';
  if (/ is closed$/.test(why)) return 'pull request closed without a merge, waiting for the engine to go on';
  return 'the pull request it waited for does not exist, waiting for the engine to go on';
}

// need(run): the words of a run that failed on a place and waits for the next one, or null (src/place.mjs placeWhy).
function waitWhy(db, t, need = () => null) {
  for (const r of db.runsOf(t.id).filter(x => x.state === 'waiting')) {
    const step = db.waitingStep(r.id), o = step?.output ?? {}, u = o.until;
    if (!step) return slotWhy(db, r, t, need(r)); // sent back to a step: no step to wait on, a slot to take
    // A time that has come: the wait is over and the run needs a slot to go on, so the card names that, not the old time.
    if (u?.kind === 'time' && u.at <= db.now() && o.kind !== 'transient' && resumesIntoWork(db, r, step)) return slotWhy(db, r, t, need(r));
    // What it waited for is gone (src/moot.mjs): the time of its wait is only the moment it was found, so the card says what happened.
    if (o.moot && !(u?.at > db.now())) return said('waits', mootWords(o.moot));
    const words = String(o.failure?.error ?? o.error ?? 'no words').slice(0, 120);
    if (o.ended) return said('waits', 'its old wait has ended and the run goes on');
    if (o.unapproved) return said('waits', 'Waits for your words: write on this ticket in the app');
    if (u?.kind === 'question') return u.ticket !== t.id ? said('question', `waits on question ${u.round} of ${u.ticket}: the same ${o.browser ? 'missing browser' : 'fault'} stopped both`, u.ticket) : said('question', 'Waits for your answer');
    if (u?.kind === 'ticket') return said('blocked', `waits for ${u.ticket} to finish`, u.ticket);
    if (u?.kind === 'event') {
      if (o.release) return said('waits', `waits for ${o.release.tool} ${o.release.version} on ${o.release.machine}`);
      if (o.quiet) return said('waits', 'waits for a moment with no run in progress on the other machine');
      if (o.archived) return said('waits', `held: ${ARCHIVED_REASON}`);
      const n = u.events.includes('pr.merged') && (o.said?.pr ?? db.pr(r.id));
      if (n && o.said?.on === 'budget') return said('waits', BUDGET_WORDS);
      if (n && o.said?.why) return said('waits', `waits for pull request ${n} to merge: ${o.said.why}`);
      if (n && o.said?.on === 'main') return said('waits', `waits for main to pass: pull request ${n} fails as main does`);
      if (n) return said('waits', o.said?.on === 'checks' ? `waits for checks on pull request ${n}` : `waits for pull request ${n} to merge`);
      return said('waits', u.events.length ? `waits for ${u.events.join(', ')}` : `waits at step ${step.id}`);
    }
    if (u?.kind === 'time') {
      if (o.kind === 'retry') return said('waits', `runs its step again after a fault with no cause found (try ${o.retry}): ${words}`);
      // A fault that sends the step on at once (its retry time has come) waits for a cell, not for the fault (live, 2026-12-22).
      if (o.kind === 'transient' && isPrPace({ message: o.error })) return said('waits', `waits its turn: ${words}`);
      const lack = o.kind === 'transient' && u.at <= db.now() ? need(r) : null;
      if (lack) return said('work-elsewhere', lack);
      if (o.kind === 'transient' && isLaunchFault(o)) return said('launch-fault', `its job could not start on the other machine, so it tries again: ${words}`);
      if (o.kind === 'transient') return u.at <= db.now() ? said('slots-full', `tries again when a cell is free: ${words}`) : said('waits', `waits out a fault, then tries again: ${words}`);
      if (o.failure) return said('waits', `runs its step again at ${clock(u.at, { now: db.now() })} after a failure: ${words}`);
      if (o.look) return said('waits', `looks again at ${clock(u.at, { now: db.now() })} at what still runs${o.look.reason ? `: ${o.look.reason.slice(0, 120)}` : ''}`);
      return said('waits', `waits until ${clock(u.at, { now: db.now() })} at step ${step.id}`);
    }
    return said('waits', `waits at step ${step.id}`);
  }
  return said('waits', db.runsOf(t.id).some(x => x.state === 'waiting') ? 'waits for its run to be sent back to a step' : 'waits, but no run of it is open');
}

// The tickets that hold a ticket, each with the work stream it sits in, so the graph draws a holder from another stream as a node and
// the hold as an edge: its open blockers, and the ticket whose question a waiting run of it joined.
export function holdersOf(db, t, B, byId = null) {
  const get = id => (byId ? byId.get(id) : db.ticket(id));
  const lane = x => B.route(x) ?? null;
  const out = [];
  for (const b of t.blockers ?? []) { const x = get(b); if (x && (!settled(x) || awaitsVersion(db, x))) out.push({ id: b, lane: lane(x), by: 'blocker' }); }
  if (t.stage === 'waiting') for (const r of db.runsOf(t.id).filter(x => x.state === 'waiting')) {
    const j = db.waitingStep(r.id)?.output?.joins, x = j && get(j.ticket);
    if (x && !out.some(h => h.id === x.id)) out.push({ id: x.id, lane: lane(x), by: 'question' });
  }
  return out;
}

// The repositories whose clone has a git fault, each with the waiting ticket that met it: the controller starts nothing new there
// (src/controller.mjs), so a ready ticket of that repository names the fault, not a place in line.
function repoFaults(db) {
  const out = new Map();
  for (const r of db.runsIn('waiting')) {
    const o = db.waitingStep(r.id)?.output;
    if (o?.kind !== 'transient' || o.auth || o.credit || o.remote || !isRepoFault(o.error)) continue;
    const repo = db.ticket(r.ticket)?.repo ?? '';
    if (!out.has(repo)) out.set(repo, r.ticket);
  }
  return out;
}

// The machines a heat cap names (src/controller.mjs checkHeat), with their verb: 'this machine is', 'this machine and box-2 are'.
export const hotNames = heat => { const m = heat?.machines?.length ? heat.machines : ['this machine']; return `${m.join(' and ')} ${m.length > 1 ? 'are' : 'is'}`; };

// The cut the heat cap makes on the slots of this machine: { machine, total, settings }, or null while it leaves them whole.
export const heatCut = heat => { const l = heat?.slots?.local; return l && l.total < l.settings ? { machine: 'this machine', total: l.total, settings: l.settings } : null; };

// Every code a reason carries: the codes of holdReason, the codes of a ticket that is not held and waits, and nothing else.
export const HOLD_CODES = ['stage', 'tracker', 'signed', 'intent', 'gate', 'unknownrepo', 'tworepos', 'nojob', 'norepo', 'blocked', 'crossing', 'cycle', 'unfiled', 'kids', 'billing', 'question', 'fixes', 'watch', 'unchanged'];
export const PLACE_CODES = ['no-stream', 'stream-off', 'paused', 'repo-fault', 'work-elsewhere', 'no-machine', 'slots-full', 'launch-fault', 'heat', 'line'];
export const STATE_CODES = ['done', 'running', 'waits']; // a ticket that is over, one that runs, and one that waits on an event, a time or a check
export const REASON_CODES = [...HOLD_CODES, ...PLACE_CODES, ...STATE_CODES];
// The codes of a ticket that waits only for a place to run: the slot reasons of src/slot-reasons.mjs read them.
export const READY_CODES = ['line', 'slots-full', 'launch-fault', 'heat', 'work-elsewhere', 'no-machine'];

// seat: gives the free places of the start plan (src/place.mjs seats), asked once and only when a reason needs the plan.
// remote: the remote slots as the engine reads them. With it, a ticket is never told to wait for a slot while a free slot may host it.
// explainer(...)(ticket) is the text; explainer(...).explain(ticket) is { code, text, on? }, the one source of both. on: the tickets
// the reason says it waits for that are not done, the API view's `blockedBy`.
export function explainer(db, L, { paused = false, all = null, seat = null, remote = null } = {}) {
  let s, byId, hc, queue, faults;
  // The heat cap lowers the machine total as the controller's start plan does (src/controller.mjs heated): the card counts the same slots.
  const heat = db.heat(), hot = heat && heat.total < (L.total ?? Infinity);
  if (hot) L = { ...L, total: heat.total };
  const state = () => (s ??= planState(db, { ...inMode(L, 'live'), ...(seat && { seat: seat() }) }));
  const holds = () => (hc ??= holdContext(db, all ?? db.tickets())); // one read of the board for every ticket this explainer explains
  const say = (code, text, on) => ({ code, text, ...(on && { on }) });
  const named = hold => hold.open ?? hold.on; // the tickets a hold of holdReason names
  // Is a place the rule leaves to the ticket up with a free slot now (src/place.mjs seats takes)? A ticket that has one is never told to
  // wait for a slot: it waits only for its turn in the line. run: the waiting run of the ticket, whose failed places count.
  const runOf = t => db.runsOf(t.id).find(x => x.state === 'waiting')?.id ?? null;
  const hostable = t => !!remote && !!seat?.()?.takes?.(t, runOf(t));
  const slotsFull = (t, text, note = '') => (hostable(t) ? say('line', `starts when its turn in the line comes, on ${seat().places(t, runOf(t)).join(' or ')}${note}`) : say('slots-full', `${text}${note}`));
  // The start plan it explains by: what schedule() picks when starts are not paused.
  // The rule leaves the run this machine alone and this machine has no free slot: the heat cap that holds it, or the runs that have it.
  const onlyHere = (sp, t, note = '') => {
    if (!sp || !sp.only(t) || !(sp.localSlots <= 0)) return null;
    const own = sp.own, cut = heatCut(heat), has = own.length ? `: ${own.join(', ')} ${own.length === 1 ? 'has' : 'have'} it` : '';
    if (cut) return say('heat', `waits: the heat cap holds ${cut.machine} at ${cut.total} of ${cut.settings} slots, and this run may run only there${has}${note}`);
    return say('work-elsewhere', `waits: it may run only on this machine, and this machine has no slot${has}${note}`);
  };
  const reason = t => {
    if (t.stage === 'done') return say('done', 'done');
    // A run sent back to an earlier step holds no slot until it is picked again: its ticket waits, and the card says what for.
    if (t.stage === 'waiting' && db.runsOf(t.id).some(r => r.state === 'waiting' && !db.waitingStep(r.id)) && !db.runsOf(t.id).some(r => r.state === 'running') && !holdsWork(db, t.id)) {
      const hold = holdReason(db, { ...t, stage: 'ready' }, holds());
      if (hold) return say(hold.code, hold.text, named(hold));
    }
    if (t.stage === 'running') {
      // A review or a proof check that a restart cut takes a slot again before it works.
      const runs = db.runsOf(t.id), cut = runs.find(x => x.state === 'interrupted' && HERE_JOBS.has(x.job));
      if (cut && !runs.some(x => x.state === 'running')) return slotWhy(db, cut, t, null);
      // A run that failed on a place runs at the next one: the card says why, not only that it runs.
      const last = db.runsOf(t.id).filter(x => x.state === 'running').map(x => failedAt(db, x.id).at(-1)).find(Boolean);
      return say('running', last ? `running now: ${PLACE_WORDS[last.at]} could not run it (${last.why})` : 'running now');
    }
    if (holdsWork(db, t.id)) return say('question', 'Waits for your answer');
    if (t.stage === 'waiting') {
      const w = waitWhy(db, t, r => seat?.()?.why?.(t, r.id) ?? null);
      // A run that waits for a place to go on starts nothing while its work stream is off: the same reason as a ready ticket's.
      if (READY_CODES.includes(w.code)) {
        const at = state().B.route(t), mode = modeOf([...L.lanes, ...L.pools].find(x => x.id === at) ?? {});
        if (at && mode !== 'live') return say('stream-off', `${at} is ${mode}: it starts nothing`);
      }
      // A place the rule gives it is free: it waits only for its turn, whatever kept it before.
      if (['slots-full', 'work-elsewhere'].includes(w.code) && hostable(t)) return say('line', `starts when its turn in the line comes, on ${seat().places(t, runOf(t)).join(' or ')}`);
      // Held by the heat cap on the one place left to it: the card names the cap; else the reason its last place failed.
      const here = ['slots-full', 'work-elsewhere'].includes(w.code) ? onlyHere(seat?.(), t) : null;
      return here?.code === 'heat' ? here : w;
    }
    const hold = holdReason(db, t, holds());
    // The owner's own hold (a stop sign) names itself; past that, no line comes first: the ticket never runs even once the rest clears.
    if (hold?.code !== 'signed' && untiedNow(state().B, t)) return say('no-stream', state().B.unplaced(t) ? UNPLACED_WHY : NO_LANE_WHY, hold && named(hold));
    if (hold && hold.code !== 'blocked') return say(hold.code, hold.text, named(hold));
    const cycle = cycleOf(byId ??= new Map(db.tickets().map(x => [x.id, x])), t.id);
    if (cycle) return say('cycle', `blocker cycle: ${cycle.join(' → ')}`, hold ? named(hold) : [cycle[1]]);
    if (hold) return say(hold.code, hold.text, named(hold));
    const st = state();
    const at = st.B.route(t);
    const mode = modeOf([...L.lanes, ...L.pools].find(x => x.id === at) ?? {});
    if (mode !== 'live') return say('stream-off', `${at} is ${mode}: it starts nothing`);
    if (paused) return say('paused', typeof paused === 'string' ? paused : 'starts are paused');
    const gone = droppedBlockers(db, t);
    const note = gone.length ? `; it no longer waits on ${gone.join(', ')}: cancelled` : '';
    const fault = (faults ??= repoFaults(db)).get(t.repo ?? '');
    if (fault && fault !== t.id) return say('repo-fault', `waits: ${fault} met a git fault in the ${t.repo || 'default'} clone, so no new run starts in that repository until it clears`);
    if (st.picks.some(x => x.ticket.id === t.id)) return say('line', `starts next in ${at}${note}`);
    const sp = seat?.();
    if (SIDE_JOBS.has(t.job)) return say(st.cap[at] > 0 ? 'line' : 'stream-off', `${st.cap[at] > 0 ? SIDE_NEXT : `${at} has 0 slots: it starts nothing`}${note}`); // it is in no line for a slot
    // A ticket whose places are other than this machine waits for them by name, with the hold of each that holds it.
    if (sp && !sp.only(t) && !sp.takes?.(t)) {
      const off = sp.off?.(t), wait = `waits for a free slot on ${sp.places(t).join(' or ')}`;
      const { kind, why, until } = off ?? {}, stamp = until ? clock(until, { day: true, now: db.now() }) : '';
      if (off) return slotsFull(t, `${wait}: the other machine takes no new run now (${kind === 'down' ? `on hold${why ? `: ${why}` : ''}, until ${stamp}` : `${why}, until the load falls`})${sp.railway?.(t) ? '; no Railway cell is free' : ''}`, note);
      if (sp.railway?.(t)) return slotsFull(t, `${wait}: no Railway cell is free`, note);
    }
    const here = onlyHere(sp, t, note);
    if (here) return here;
    // Passed over for a place (planState, L.seat): its turn came and no place the rule leaves it was up with a free slot.
    if (st.passed.has(t.id)) return slotsFull(t, `waits for a free slot on ${sp?.places?.(t)?.join(' or ') ?? PLACE_WORDS.here}`, note);
    // Each ready ticket's place in its lane's line, counted once for every ticket this explainer explains.
    if (!queue) { queue = { at: new Map(), size: new Map() }; for (const x of st.ready) { if (SIDE_JOBS.has(x.job)) continue; const l = st.B.route(x); queue.size.set(l, (queue.size.get(l) ?? 0) + 1); queue.at.set(x.id, queue.size.get(l)); } }
    const slots = Math.min(st.cap[at], L.total ?? Infinity);
    // Its stream has every slot in use after this pass's picks: it is beyond the stream's slot count, not a ticket that waits beside a free slot.
    const full = !SIDE_JOBS.has(t.job) && Number(st.used?.[at]) >= st.cap[at];
    const heated = hot && slots < st.cap[at];
    return { ...say(heated ? 'heat' : 'line', `${nth(queue.at.get(t.id) ?? (queue.size.get(at) ?? 0) + 1)} in ${at}, ${plural(slots, 'slot')}${heated ? ` while ${hotNames(heat)} hot` : ''}${note}`), ...(full && { streamFull: true }) };
  };
  // A ticket that is done blocks nothing, and neither does one the tracker cancelled or the board never read.
  const explain = t => {
    const { on, ...r } = reason(t);
    const open = (on ?? []).filter(id => { const x = id !== t.id && db.ticket(id); return x && x.stage !== 'done' && !cancelled(x); });
    return open.length ? { ...r, on: open } : r;
  };
  return Object.assign(t => explain(t).text, { explain, picks: () => state().picks });
}

// An open ticket waiting to start (new or ready, intent open, no gate) that no work stream will ever run: unplaced, or no lane takes it.
const untiedNow = (B, t) => ['new', 'ready'].includes(t.stage) && (t.intent ?? 'open') === 'open' && !isGate(t) && (B.unplaced(t) || !B.route(t));

// The heat wait's record: `heatwait:<ticket>` is set while the card says the heat cap holds the one machine that can host the run.
// Writes one line to `log` when the wait starts, none while it lasts, and clears the record when it ends.
export const HEAT_WAIT_KEY = 'heatwait:';
export function markHeatWait(db, L, { seat = null, remote = null, log = () => {} } = {}, all = db.tickets()) {
  if (!heatCut(db.heat())) { for (const k of db.kvKeys(HEAT_WAIT_KEY)) db.kvDelete(k); return; }
  const why = explainer(db, L, { all, seat, remote });
  for (const t of all) {
    const held = ['new', 'ready', 'waiting'].includes(t.stage) && why.explain(t).text.startsWith('waits: the heat cap');
    const had = db.kv(HEAT_WAIT_KEY + t.id) !== null;
    if (held && !had) { db.kv(HEAT_WAIT_KEY + t.id, db.now()); log(`${t.id} waits: ${why.explain(t).text.slice('waits: '.length)}`); }
    else if (!held && had) db.kvDelete(HEAT_WAIT_KEY + t.id);
  }
}

// The no-line hold's record: `noline:<ticket>` holds the time the hold started. Written by the tick when the hold starts, cleared when
// it ends (the ticket placed, started, held or closed), so the status can tell how long a ticket has waited with no line to run it.
export const NOLINE_KEY = 'noline:';
export function markNoLine(db, L, all = db.tickets()) {
  // Read from the tickets and outcomes alone, so the marks are settled once for each change of those tables.
  const m = all === db.tickets() && db.viewMemo ? db.viewMemo(`noline:${JSON.stringify(L)}`, ['tickets', 'outcomes'], () => ({ applied: false })) : { applied: false };
  if (m.applied) return;
  m.applied = true;
  const B = board(db, L, all);
  const now = new Set(all.filter(t => untiedNow(B, t)).map(t => t.id));
  for (const id of now) if (db.kv(NOLINE_KEY + id) === null) db.kv(NOLINE_KEY + id, db.now());
  for (const k of db.kvKeys(NOLINE_KEY)) if (!now.has(k.slice(NOLINE_KEY.length))) db.kvDelete(k);
}

// The owner's status lines for the no-line hold: each To Do ticket under an outcome no work stream runs, held more than `after` ms,
// once, with the step that ties it to a line. Read only: a ticket the tick has not marked yet is not listed.
export function noLineStatus(db, L, { after = 24 * 3600_000 } = {}) {
  const all = db.tickets(), B = board(db, L, all), byId = new Map(all.map(t => [t.id, t]));
  const streams = L.lanes.filter(l => !l.catchAll && modeOf(l) === 'live').map(l => `stream:${l.id}`);
  const tie = streams.length ? `add one of the labels ${streams.join(', ')}` : 'add a work stream for it';
  const out = [];
  for (const k of db.kvKeys(NOLINE_KEY)) {
    const t = byId.get(k.slice(NOLINE_KEY.length)), since = Number(db.kv(k));
    if (!t || outcomeKey(t) === t.id || !untiedNow(B, t) || !(db.now() - since > after)) continue;
    out.push(`no line: ${t.id} waits in To Do ${Math.floor((db.now() - since) / (24 * 3600_000))} d under ${outcomeKey(t)}, which no work stream runs. To tie it to a line, on ${outcomeKey(t)} ${tie}`);
  }
  return out;
}
