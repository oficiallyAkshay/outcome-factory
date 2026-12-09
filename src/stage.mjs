// A ticket's stage, derived. The tracker owns intent: the ticket exists and is open (buildable), held (open in a
// tracker state the config does not map, so never built), closed, or cancelled. The kernel owns execution: runs
// and questions. The stage is a function of both, and stageOf below is the only place it is computed. The stored
// tickets.stage column is a cache that db.refreshStage writes from it.
// The tracker never says 'running' or 'waiting': only a run does.
// The Done-when lines of a ticket's text are read here too, so the kernel and the adapters share one reader.

// Runs that are still open: a job holds them, or they wait. A cancelling run still works until its job stops.
export const OPEN_RUN = ['running', 'interrupted', 'cancelling', 'waiting'];

// The intent a stage name stands for, for callers that still state a ticket by stage (the app, the command line,
// an older config's state map). 'running' and 'waiting' are only an open ticket: a run, not the tracker, makes them.
// The intents a tracker may state: the ticket is open (buildable), held, closed or cancelled.
const INTENTS = ['open', 'held', 'closed', 'cancelled'];

// The stage names a state map may use (an older config states a ticket by stage).
const STAGES = ['new', 'ready', 'running', 'waiting', 'done', 'stopped'];

// The intent a tracker's state value stands for: an intent passes through; a stage name maps by intentOfStage. A
// word that is neither (a typo) is held, never the most permissive intent: a held ticket is not built.
export const intentOf = v => (INTENTS.includes(v) ? v : STAGES.includes(v) ? intentOfStage(v) : 'held');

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

// The one definition of an open question: a ticket's question of its highest round (the latest one written if a round
// repeats) that has no answer of the same round. Rows are the entries, oldest first; ids = null reads every ticket.
export function openQuestionRows(raw, ids = null) {
  const only = ids ? `AND q.ticket IN (${ids.map(() => '?').join(',')})` : '';
  return raw.prepare(`SELECT q.* FROM entries q WHERE q.kind='question' ${only}
      AND q.rowid = (SELECT rowid FROM entries WHERE ticket=q.ticket AND kind='question' ORDER BY round DESC, rowid DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM entries a WHERE a.ticket=q.ticket AND a.kind='answer' AND a.round=q.round)
    ORDER BY q.at, q.rowid`).all(...(ids ?? []));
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
      r.end_reason='keep_open' keepOpen, r.end_reason='withdrawn' withdrawn
    FROM runs r WHERE r.rowid IN (SELECT max(rowid) FROM runs WHERE state IN ('done','failed','cancelled','paused') ${only} GROUP BY ticket)`).all(...args))
    of(r.ticket).last = { ...r, keepOpen: !!r.keepOpen, withdrawn: !!r.withdrawn };
  for (const q of openQuestionRows(raw, ids)) of(q.ticket).asked = true;
  return facts;
}

// The Done-when lines of a ticket's text: the list items under a "Done when" heading, up to the next heading or a
// blank line after the list, with any checkbox taken off. The text is the tracker's; a tick on it is not a result.
export const doneWhen = body => items(String(body ?? '').split('\n')).map(x => x.text);
function items(rows) {
  const at = rows.findIndex(l => /^\s*(#+\s*)?(done when|kept true when)\b/i.test(l));
  const out = [];
  if (at < 0) return out;
  for (let i = at + 1; i < rows.length; i++) {
    if (/^\s*#/.test(rows[i]) || (out.length && !rows[i].trim())) break;
    const m = rows[i].match(/^\s*[-*]\s*(\[[ xX]\]\s*)?(.+?)\s*$/);
    if (m) out.push({ i, text: m[2] });
  }
  return out;
}

// The text with Done-when line `line` ticked, when that line still reads `text` and has an open checkbox; else null.
// Nothing else in the text changes.
export function tickLine(body, line, text) {
  const rows = String(body ?? '').split('\n');
  const it = items(rows)[line - 1];
  if (it?.text !== text) return null;
  const ticked = rows[it.i].replace(/^(\s*[-*]\s*)\[ \]/, '$1[x]');
  if (ticked === rows[it.i]) return null;
  rows[it.i] = ticked;
  return rows.join('\n');
}
