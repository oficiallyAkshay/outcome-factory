// Pull requests of one repository take turns to be brought up to date with main (a repository that merges only branches that are up to
// date). Each update starts every check again, so with many armed pull requests at once none of them could finish its checks before the
// next merge put it behind again. One pull request has the turn: the engine brings only that one up to date, and the others wait.
// The turn goes to the pull request that repairs a red main first, then to an urgent ticket (its own priority or that of an outcome above it),
// then to the one armed the longest.
// It passes on when the pull request merges, closes, conflicts or fails a check (its run leaves the wait), or after TURN_MS.
export const TURN_MS = 45 * 60000;
export const TURN_LOOK_MS = 60000; // a waiting pull request looks again at this interval: a passed turn sends no event of its own

export const repairTicket = t => (t?.roles ?? []).includes('main-repair');
export const urgentTicket = (db, t) => {
  for (let x = t, n = 0; x && n < 20; x = db.ticket(x.parent ?? x.outcome), n++) { if (x.priority === 1) return true; if (!(x.parent ?? x.outcome) || (x.parent ?? x.outcome) === x.id) break; }
  return false;
};

// The pull requests of the ticket's repository whose run waits at its merge now, as { run, ticket, pr, since, urgent }.
function waiting(db, ticket) {
  const out = [];
  for (const s of db.activeSteps()) {
    if (s.state !== 'waiting') continue;
    const t = db.ticket(s.ticket);
    if (!t || (t.repo ?? null) !== (ticket.repo ?? null) || ['done', 'stopped'].includes(t.stage)) continue;
    const o = db.waitingStep(s.run)?.output;
    if (!o?.until?.events?.includes?.('pr.merged') || db.meta(`out:${s.run}`)) continue; // out: it conflicts or fails a check
    const pr = o.said?.pr ?? db.pr(s.run);
    if (pr) out.push({ run: s.run, ticket: s.ticket, pr, since: Number(db.meta(`armed:${s.run}`)) || s.at, urgent: urgentTicket(db, t), repair: repairTicket(t) });
  }
  return out;
}

// Whether this run holds the turn of its repository: { mine: true } or { mine: false, ahead: <pull request number> }.
export function mergeTurn(db, run, ticket) {
  const now = db.now();
  db.meta(`out:${run}`, null); // it reads fine again: it competes again
  if (!db.meta(`armed:${run}`)) db.meta(`armed:${run}`, now);
  const key = `turn:${ticket.repo ?? ''}`;
  const all = waiting(db, ticket);
  if (!all.some(w => w.run === run)) all.push({ run, ticket: ticket.id, pr: db.pr(run), since: now, urgent: urgentTicket(db, ticket), repair: repairTicket(ticket) });
  const held = JSON.parse(db.meta(key) ?? 'null');
  // The holder may be between two reads of its wait (its step then runs, never waits): its run still being open keeps its turn.
  const open = r => ['running', 'waiting'].includes(db.run(r)?.state);
  if (held && open(held.run) && !db.meta(`out:${held.run}`) && !all.some(w => w.run === held.run)) all.push({ run: held.run, ticket: db.run(held.run).ticket, pr: db.pr(held.run), since: Number(db.meta(`armed:${held.run}`)) || held.at, urgent: false, repair: repairTicket(db.ticket(db.run(held.run).ticket)) });
  if (held && all.some(w => w.run === held.run)) {
    if (now - held.at < TURN_MS) return held.run === run ? { mine: true } : { mine: false, ahead: all.find(w => w.run === held.run).pr };
    // Its checks have run for the whole time: it goes to the back of the line.
    db.meta(`armed:${held.run}`, now);
    for (const w of all) if (w.run === held.run) w.since = now;
  }
  const next = all.filter(w => !(held && w.run === held.run && now - held.at >= TURN_MS) || all.length === 1)
    .sort((a, b) => (b.repair - a.repair) || (b.urgent - a.urgent) || (a.since - b.since) || String(a.run).localeCompare(String(b.run)))[0];
  db.meta(key, JSON.stringify({ run: next.run, at: now }));
  return next.run === run ? { mine: true } : { mine: false, ahead: next.pr };
}

// A pull request that merged, closed, conflicts or fails a check gives up its turn.
export function releaseTurn(db, run, ticket) {
  const key = `turn:${ticket.repo ?? ''}`;
  db.meta(`out:${run}`, 1);
  if (JSON.parse(db.meta(key) ?? 'null')?.run === run) db.meta(key, null);
}
