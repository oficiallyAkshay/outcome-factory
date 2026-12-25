// Pull requests of one repository take turns to be brought up to date with main (a repository that merges only branches that are up to
// date). Each update starts every check again, so with many armed pull requests at once none of them could finish its checks before the
// next merge put it behind again. One pull request has the turn: the engine brings only that one up to date, and the others wait.
// The turn goes to the pull request that repairs a red main first, then to an urgent ticket (its own priority or that of an outcome above it),
// then to the one armed the longest.
// It passes on when the pull request merges, closes, conflicts or fails a check (its run leaves the wait), or after TURN_MS.
// A run that needs the turn stands in the line: one that waits for it or for a green main, the one that holds it, and a repair or an urgent one. A passed turn
// sends no event, so the engine's look hands it out (handTurn) and wakes that run only (src/controller.mjs mergeLookTick).
export const TURN_MS = 45 * 60000;

// The deadlines of a refusal that passes by itself (a mergeable state not worked out yet, a race with another merge, a run not yet
// started): minutes, each longer than the one before, then none. `what` names the pull request's head and the reason.
export const LATER_MINUTES = [0.5, 1, 2, 4, 8, 10, 10, 10, 10];
export function laterAt(db, what) {
  for (const [i, minutes] of LATER_MINUTES.entries()) {
    const key = `held:later:${what}:${i}`, a = db.alarmed(key);
    if (!a.count) { db.alarm({ key, until: db.now() + minutes * 60000 }); return db.alarmed(key).until; }
    if (a.until > db.now()) return a.until;
  }
  return 0;
}

export const repairTicket = t => (t?.roles ?? []).includes('main-repair');
export const urgentTicket = (db, t) => {
  for (let x = t, n = 0; x && n < 20; x = db.ticket(x.parent ?? x.outcome), n++) { if (x.priority === 1) return true; if (!(x.parent ?? x.outcome) || (x.parent ?? x.outcome) === x.id) break; }
  return false;
};

// The pull requests of the ticket's repository whose run waits for the turn now, as { run, ticket, pr, since, urgent }.
export function waiting(db, ticket) {
  const out = [];
  for (const s of db.activeSteps()) {
    if (s.state !== 'waiting') continue;
    const t = db.ticket(s.ticket);
    if (!t || (t.repo ?? null) !== (ticket.repo ?? null) || ['done', 'stopped'].includes(t.stage)) continue;
    const o = db.waitingStep(s.run)?.output;
    if (!o?.until?.events?.includes?.('pr.merged') || db.meta(`out:${s.run}`)) continue; // out: it conflicts or fails a check
    const repair = repairTicket(t), urgent = urgentTicket(db, t);
    // Up to date as far as it read: it needs no turn. A repair and an urgent ticket keep their place, so no other one goes first.
    if (['checks', 'merge', 'files'].includes(o.said?.on) && !repair && !urgent) continue;
    const pr = o.said?.pr ?? db.pr(s.run);
    if (pr) out.push({ run: s.run, ticket: s.ticket, pr, since: since(db, s.run, s.at), urgent, repair });
  }
  return out;
}

const heldBy = (db, ticket) => JSON.parse(db.meta(`turn:${ticket.repo ?? ''}`) ?? 'null');
const since = (db, run, fallback) => Number(db.meta(`armed:${run}`)) || fallback;
// The line, the holder of the turn in it. The holder may be between two reads of its wait, or wait for its checks: its run still being
// open keeps its turn.
function lineOf(db, ticket) {
  const all = waiting(db, ticket), held = heldBy(db, ticket);
  if (held && ['running', 'waiting'].includes(db.run(held.run)?.state) && !db.meta(`out:${held.run}`) && !all.some(w => w.run === held.run)) {
    const t = db.ticket(db.run(held.run).ticket);
    all.push({ run: held.run, ticket: t.id, pr: db.pr(held.run), since: since(db, held.run, held.at), urgent: false, repair: repairTicket(t) });
  }
  return { all, held };
}
// Who has the turn of this line at `now`: the holder within TURN_MS, else the first in line. A holder whose time is up goes to the back.
function pick(all, held, now) {
  const mine = held && all.find(w => w.run === held.run);
  if (mine && now - held.at < TURN_MS) return mine;
  if (mine) mine.since = now;
  return all.filter(w => w !== mine || all.length === 1)
    .sort((a, b) => (b.repair - a.repair) || (b.urgent - a.urgent) || (a.since - b.since) || String(a.run).localeCompare(String(b.run)))[0] ?? null;
}

// Gives the turn of a line to who has it now, and writes it when it changes, so TURN_MS counts from that moment.
function give(db, ticket, line, held, now) {
  const expired = !!held && now - held.at >= TURN_MS && line.some(w => w.run === held.run);
  if (expired) db.meta(`armed:${held.run}`, now); // its checks have run for the whole time: it goes to the back of the line
  const next = pick(line, held, now);
  if (next && (!held || next.run !== held.run || expired)) db.meta(`turn:${ticket.repo ?? ''}`, JSON.stringify({ run: next.run, at: now }));
  return next;
}

// The engine's look hands the turn of the ticket's repository out: the run that has it now, or null when nothing waits. A run that
// `may` not start (open questions, a hold) is left out of the line, so it never blocks it.
export function handTurn(db, ticket, may = () => true) {
  const { all, held } = lineOf(db, ticket);
  return give(db, ticket, all.filter(w => may(w.run)), held, db.now())?.run ?? null;
}
export const turnHolder = (db, ticket) => heldBy(db, ticket)?.run ?? null;

// Whether this run holds the turn of its repository: { mine: true } or { mine: false, ahead: <pull request number> }.
export function mergeTurn(db, run, ticket) {
  const now = db.now();
  db.meta(`out:${run}`, null); // it reads fine again: it competes again
  if (!db.meta(`armed:${run}`)) db.meta(`armed:${run}`, now);
  const { all, held } = lineOf(db, ticket);
  if (!all.some(w => w.run === run)) all.push({ run, ticket: ticket.id, pr: db.pr(run), since: since(db, run, now), urgent: urgentTicket(db, ticket), repair: repairTicket(ticket) });
  const next = give(db, ticket, all, held, now);
  return next.run === run ? { mine: true } : { mine: false, ahead: next.pr };
}

// A pull request that merged, closed, conflicts or fails a check gives up its turn.
export function releaseTurn(db, run, ticket) {
  const key = `turn:${ticket.repo ?? ''}`;
  db.meta(`out:${run}`, 1);
  if (JSON.parse(db.meta(key) ?? 'null')?.run === run) db.meta(key, null);
}
