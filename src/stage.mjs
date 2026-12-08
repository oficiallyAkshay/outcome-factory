// A ticket's stage, derived. The tracker owns intent: the ticket exists and is open (buildable), held (open in a
// tracker state the config does not map, so never built), closed, or cancelled. The kernel owns execution: runs
// and questions. The stage is a function of both, and stageOf below is the only place it is computed. The stored
// tickets.stage column is a cache that db.refreshStage writes from it; each tick heals every row that differs.
// The tracker never says 'running' or 'waiting': only a run does.

export const INTENTS = ['open', 'held', 'closed', 'cancelled'];

// Runs that are still open: a job holds them, or they wait. A cancelling run still works until its job stops.
export const OPEN_RUN = ['running', 'interrupted', 'cancelling', 'waiting'];

// The intent a stage name stands for, for callers that still state a ticket by stage (the app, the command line,
// an older config's state map). 'running' and 'waiting' are only an open ticket: a run, not the tracker, makes them.
// The intent a tracker's state value stands for: an intent passes through; any other is a stage name.
export const intentOf = v => (INTENTS.includes(v) ? v : intentOfStage(v));

export function intentOfStage(stage) {
  if (stage === 'done') return 'closed';
  if (stage === 'stopped') return 'cancelled';
  return 'open';
}

// facts: { open: the ticket's open run or null, last: its latest ended run or null, with keepOpen (a review that
// wrote more work or asked) and withdrawn (cancelled because other work ranks ahead, not stopped), asked: an open
// question }. ticket: { intent, opened (when the tracker last reopened it), job, kind }.
export function stageOf(ticket, { open = null, last = null, asked = false } = {}) {
  const intent = ticket.intent ?? 'open';
  if (intent === 'closed') return 'done';
  if (intent === 'cancelled') return 'stopped';
  if (open) return open.state === 'waiting' ? 'waiting' : 'running';
  if (asked) return 'waiting';
  // A reopen (the tracker, or a restart) comes after the end it lifts, even within the same millisecond.
  const reopened = ticket.opened != null && ticket.opened >= (last?.ended ?? 0);
  if (last?.state === 'done' && !last.keepOpen && !reopened) return 'done';
  const stop = last?.state === 'failed' || (last?.state === 'cancelled' && !last.withdrawn);
  if (stop && !reopened) return 'stopped';
  if (intent !== 'open' || !ticket.job || ticket.kind === 'gate') return 'new';
  return 'ready';
}

// The facts stageOf needs, for one ticket (ids = [id]) or for all (ids = null), in a few queries.
export function stageFacts(raw, ids = null) {
  const only = ids ? `AND ticket IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids ?? [];
  const facts = new Map();
  const of = id => facts.get(id) ?? facts.set(id, {}).get(id);
  for (const r of raw.prepare(`SELECT ticket, state FROM runs WHERE state IN (${OPEN_RUN.map(s => `'${s}'`).join(',')}) ${only}
    ORDER BY started, rowid`).all(...args)) {
    const f = of(r.ticket);
    // A working run counts before one that waits: the ticket shows what it does now.
    if (!f.open || f.open.state === 'waiting') f.open = r;
  }
  // The latest run that ended; a paused run stops nothing (its ticket is ready again).
  for (const r of raw.prepare(`SELECT r.ticket, r.id, r.state, r.ended,
      EXISTS (SELECT 1 FROM steps s WHERE s.run=r.id AND json_valid(s.output) AND json_extract(s.output,'$.keepOpen')=1) keepOpen,
      EXISTS (SELECT 1 FROM entries e WHERE e.ticket=r.ticket AND e.key='withdrawn:' || r.id) withdrawn
    FROM runs r WHERE r.rowid IN (SELECT max(rowid) FROM runs WHERE state IN ('done','failed','cancelled','paused') ${only} GROUP BY ticket)`).all(...args))
    of(r.ticket).last = { ...r, keepOpen: !!r.keepOpen, withdrawn: !!r.withdrawn };
  // An open question: the last question has no answer of its round.
  for (const q of raw.prepare(`SELECT q.ticket FROM entries q WHERE q.kind='question' ${only.replace('ticket', 'q.ticket')}
      AND q.round = (SELECT max(round) FROM entries WHERE ticket=q.ticket AND kind='question')
      AND NOT EXISTS (SELECT 1 FROM entries a WHERE a.ticket=q.ticket AND a.kind='answer' AND a.round=q.round)`).all(...args))
    of(q.ticket).asked = true;
  return facts;
}
