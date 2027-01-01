// A ticket's stage, derived. The tracker owns intent: the ticket exists and is open (buildable), held (open in a
// tracker state the config does not map, so never built), closed, or cancelled. The kernel owns execution: runs
// and questions. The stage is a function of both, and stageOf below is the only place it is computed. The stored
// tickets.stage column is a cache that db.refreshStage writes from it.
// The tracker never says 'running' or 'waiting': only a run does.
import { sameClock } from './time.mjs';

// A cancelling run still works until its job stops.
// One fault, whatever ticket, run or count it names: the text with its numbers and ids taken out.
// Two more words of one cause: a commit id (7 to 40 hex characters with a digit; its letters would stay when the digits go) and the
// follow-on of a broken pipe (its line and every line after it name the file being unpacked when it broke, which changes between reads).
const BROKEN_PIPE = /[^\n]*\bbroken pipe\b[\s\S]*/i;
export const faultOf = error => sameClock(error).replace(BROKEN_PIPE, ' broken pipe').toLowerCase().replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, '<sha>').replace(/\b[a-z][a-z0-9]*-\d+\b/g, '<id>').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 300);
// Every cause a cancelled run may store in runs.withdrawn_by (db.moveRun's `by`). There is no `other`: a cancel with no cause
// stores none, and the stops count reads it (docs/reference/stops.md). The last row is the hold codes holdReason (src/router.mjs) returns.
export const CAUSES = ['heat', 'order', 'pause', 'restart', 'person', 'ended', 'renumbered', 'sign', 'blocker', 'outcome', 'waits', 'moved', 'fix', 'parked', 'settled',
  'stage', 'tracker', 'intent', 'gate', 'tworepos', 'unknownrepo', 'nojob', 'norepo', 'unfiled', 'kids', 'billing', 'question', 'fixes', 'watch', 'age', 'appchange'];
// The withdrawals that are the engine stopping and starting work again: a hot Mac (heat) or work placed ahead of it (order). Every other
// cause is a hold or a hand-off that keeps the ticket stopped until something changes (a blocker, a question, a stop sign, a pause, a person,
// a fix, a move), and a run with no recorded cause is not proven churn; none of them counts toward the withdrawn alarm.
export const CHURN = ['heat', 'order'];
// Only a stop in the window counts: a ticket stopped five times over weeks is not stopping and starting again and again. A run still
// stopping has no end time yet, so it counts.
export const churned = (runs, since = 0) => runs.filter(r => r.end_reason === 'withdrawn' && CHURN.includes(r.withdrawn_by) && (r.ended ?? Infinity) >= since);
// The causes a caller of POST /api/runs/:id/cancel may name.
export const CANCEL_CAUSES = ['pause', 'restart', 'order', 'heat'];
// The one place that lists the states of a run and the closed states of a ticket (a leaf: tests/one-state-module.test.mjs).
export const OPEN_RUN = ['running', 'interrupted', 'cancelling', 'waiting'];
// A run that finished by itself or was cancelled; a superseded run is also ended.
export const FINISHED_RUN = ['done', 'failed', 'cancelled'];
export const ENDED_RUN = [...FINISHED_RUN, 'superseded'];
export const CLOSED_TICKET = ['closed', 'cancelled'];
// The ticket stages that end a ticket.
export const CLOSED_STAGE = ['done', 'stopped'];
// Ended: no such ticket, closed or cancelled in the tracker, or done or stopped on the board.
export const ticketOver = t => !t || CLOSED_TICKET.includes(t.intent) || CLOSED_STAGE.includes(t.stage);
export const sqlList = list => list.map(s => `'${s}'`).join(',');

const INTENTS = ['open', 'held', 'closed', 'cancelled'];
export const STAGES = ['new', 'ready', 'running', 'waiting', 'done', 'stopped'];
// The stages a tracker status may be written as: every stage but 'new'.
export const WRITE_STAGES = STAGES.slice(1);
// The stages a ticket still has work in.
export const LIVE_STAGES = STAGES.slice(0, 4);

// An intent passes through; a stage name maps by intentOfStage. Stored tickets hold only intents, but the tracker status maps
// still write stage names (adapters/tracker/*.mjs DEFAULT_STATES map completed to 'done', canceled to 'stopped', and a saved
// `states.in` override may say 'ready'), and their reader is this one (adapters/tracker/core.mjs), so the stage branch stays.
// A word that is neither (a typo) is held, never the most permissive intent: a held ticket is not built.
export const intentOf = v => (INTENTS.includes(v) ? v : STAGES.includes(v) ? intentOfStage(v) : 'held');

// Only a read of the tracker sets a tracker ticket's intent. An intent the engine wants for one (a gate its outcome closes, a
// restart, a parked ticket the owner sends on) waits under this key as a status to write; the tracker's push writes it and reads
// the ticket back (adapters/tracker/core.mjs). A local-board ticket ('local') is the database itself: its intent is set at once.
export const OWED_INTENT = 'intent:owed:';
export const tracked = (t, tracker) => !!tracker && tracker !== 'local' && t?.source === tracker;
export const STAGE_OF_INTENT = { open: 'ready', closed: 'done', cancelled: 'stopped' };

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
  // A run that waits holds no slot, so its ticket waits, a run sent back to an earlier step (a redo) included: it goes on when a slot is
  // free (src/router.mjs explainer says what for), and its stage is running again from that move (src/controller.mjs).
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

// An open question that holds no work: its outcome's looks and runs go on while it waits. A watcher's missed-look alarm (src/watch.mjs).
export const holdsNoWork = body => !!body && !!body.missed;

// The one definition of an open question: a ticket's question of its highest round (the latest one written if a round
// repeats) that has no answer of the same round and that the engine did not close (`settled:`, src/questions.mjs). ids = null reads every ticket.
export function openQuestionRows(raw, ids = null) {
  const only = ids ? `AND q.ticket IN (${ids.map(() => '?').join(',')})` : '';
  return raw.prepare(`SELECT q.* FROM entries q WHERE q.kind='question' ${only}
      AND q.rowid = (SELECT rowid FROM entries WHERE ticket=q.ticket AND kind='question' ORDER BY round DESC, rowid DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM entries a WHERE a.ticket=q.ticket AND a.kind='answer' AND a.round=q.round)
      AND NOT EXISTS (SELECT 1 FROM entries s WHERE s.key='settled:' || q.ticket || ':' || q.round)
    ORDER BY q.at, q.rowid`).all(...(ids ?? []));
}

// A done report's run (src/report.mjs) works on an outcome that is already closed, and a proof check (src/proof-read.mjs) only reads
// its proofs, and a waiting run (src/waiting.mjs) only names what its lines wait on: none moves the outcome's stage.
const SIDE = `coalesce(job, '') NOT IN ('report', 'proof-check', 'waiting')`;
export function stageFacts(raw, ids = null) {
  const only = ids ? `AND ticket IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids ?? [];
  const facts = new Map();
  const of = id => facts.get(id) ?? facts.set(id, {}).get(id);
  for (const r of raw.prepare(`SELECT ticket, state, state='waiting' AND EXISTS (SELECT 1 FROM steps s WHERE s.run=runs.id AND s.state='redo') AND NOT EXISTS (SELECT 1 FROM steps s WHERE s.run=runs.id AND s.state='waiting') redo FROM runs WHERE state IN (${sqlList(OPEN_RUN)}) AND ${SIDE} ${only}
    ORDER BY started, rowid`).all(...args)) {
    const f = of(r.ticket);
    // A working run counts before one that waits: the ticket shows what it does now.
    if (!f.open || f.open.state === 'waiting') f.open = { ...r, redo: !!r.redo };
  }
  for (const r of raw.prepare(`SELECT r.ticket, r.id, r.state, r.ended,
      r.end_reason='keep_open' keepOpen, r.end_reason='withdrawn' withdrawn
    FROM runs r WHERE r.rowid IN (SELECT max(rowid) FROM runs WHERE state IN (${sqlList(FINISHED_RUN)}) AND ${SIDE} ${only} GROUP BY ticket)`).all(...args))
    of(r.ticket).last = { ...r, keepOpen: !!r.keepOpen, withdrawn: !!r.withdrawn };
  // A question that holds no work (holdsNoWork: a missed-look alarm, a producer question) leaves the stage alone: its looks go on.
  for (const q of openQuestionRows(raw, ids)) if (!holdsNoWork(JSON.parse(q.body))) of(q.ticket).asked = true;
  return facts;
}

// The Done-when lines of a ticket's text: the list items under a "Done when" heading, up to the next heading or a
// blank line after the list, with any checkbox taken off. The text is the tracker's; a tick on it is not a result.
// An indented row under an item that is not itself an item is that item's description (several join with a space).
// doneWhenDetail is { text, detail } with detail null when the item has none.
// A line may end with its key in brackets, `Linear wins [linear-wins]`: the key is taken off the text and kept as `key` (null
// without one). A child ticket ties to the line by that key in its title (tieOf).
// With `rows`, each also keeps its detail rows one to a line, so an After row (src/after.mjs) reads from the start of its line.
export const doneWhenDetail = (body, { rows = false } = {}) => items(String(body ?? '').split('\n'))
  .map(x => ({ text: x.text, detail: x.detail, key: x.key, ...(rows ? { rows: x.rows.join('\n') || null } : {}) }));
const KEY = '[a-z0-9][a-z0-9-]*[a-z0-9]';
// A tracker that stores markdown may escape the brackets (Linear writes `\[key\]`), and an earlier engine that missed that
// appended a key on every pass: every trailing key is read, the last one counts, and stampKeys writes the line back with one.
const LINE_KEY = new RegExp(`^(.*?)((?:\\s*\\\\?\\[${KEY}\\\\?\\])+)$`), ONE_KEY = new RegExp(`\\\\?\\[(${KEY})\\\\?\\]`, 'g');
const TITLE_KEYS = new RegExp(`\\[(${KEY})\\]`, 'g');
const lineKey = s => { const m = s.match(LINE_KEY); if (!m) return null; const ks = [...m[2].matchAll(ONE_KEY)].map(k => k[1]); return { text: m[1], key: ks.at(-1), count: ks.length }; };
// The line keys a title names, each once.
export const titleKeys = title => [...new Set([...String(title ?? '').matchAll(TITLE_KEYS)].map(m => m[1]))];
// The title with its keys taken off and `key` put at the end (no key: only taken off).
// A text with its line keys taken off: the engine's own stamping is no edit of the text.
export const keyless = text => String(text ?? '').replace(TITLE_KEYS, '').replace(/[ \t]+$/gm, '');
export const withKey = (title, key) => `${String(title ?? '').replace(TITLE_KEYS, '').replace(/\s+/g, ' ').trim()}${key ? ` [${key}]` : ''}`;
// A key made from a line's first words, unique among `taken`.
export function deriveKey(text, taken = new Set()) {
  const words = String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 3);
  while (words.length > 1 && words.join('-').length > 24) words.pop(); // whole words only
  const base = words.join('-').slice(0, 24);
  const root = base.length >= 2 ? base : `line${base}`;
  let k = root;
  for (let n = 2; taken.has(k); n++) k = `${root}-${n}`;
  return k;
}
// The text with a key written at the end of each Done-when line that has none, and a line that carries its key more than
// once written back with one; the same text when every line has exactly one.
export function stampKeys(body) {
  const rows = String(body ?? '').split('\n'), its = items(rows);
  const taken = new Set(its.map(x => x.key).filter(Boolean));
  let changed = false;
  for (const it of its.filter(x => x.keys > 1)) { rows[it.i] = `${it.head}${it.text} [${it.key}]`; changed = true; }
  for (const it of its.filter(x => !x.key)) { const k = deriveKey(it.text, taken); taken.add(k); rows[it.i] = `${rows[it.i].trimEnd()} [${k}]`; changed = true; }
  return changed ? rows.join('\n') : String(body ?? '');
}
// How a child ties to its outcome's lines: one known key in its title gives { line }; a title with no key, an unknown key or
// two keys gives { flag: 'none' | 'unknown' | 'several' } and no line. An outcome whose lines have no keys yet flags nothing.
export function tieOf(title, lines) {
  const keyed = (lines ?? []).filter(l => l.key);
  if (!keyed.length) return { line: null, flag: null };
  const keys = titleKeys(title), hit = keys.length === 1 ? keyed.find(l => l.key === keys[0]) : null;
  if (hit) return { line: hit.line, flag: null };
  return { line: null, flag: !keys.length ? 'none' : keys.length > 1 ? 'several' : 'unknown' };
}
function items(rows) {
  const at = rows.findIndex(l => /^\s*(#+\s*)?(done when|kept true when)\b/i.test(l));
  const out = [];
  if (at < 0) return out;
  for (let i = at + 1; i < rows.length; i++) {
    if (/^\s*#/.test(rows[i]) || (out.length && !rows[i].trim())) break;
    const m = rows[i].match(/^\s*[-*]\s*(\[[ xX]\]\s*)?(.+?)\s*$/);
    if (m) { const k = lineKey(m[2]); out.push({ i, text: k ? k.text : m[2], key: k ? k.key : null, keys: k ? k.count : 0, head: rows[i].match(/^\s*[-*]\s*(\[[ xX]\]\s*)?/)[0], detail: null, rows: [] }); }
    else if (out.length && /^\s+\S/.test(rows[i]) && !/^\s*\d+[.)]\s/.test(rows[i])) {
      const last = out[out.length - 1];
      last.detail = last.detail ? `${last.detail} ${rows[i].trim()}` : rows[i].trim();
      last.rows.push(rows[i].trim());
    }
  }
  return out;
}

// The text with Done-when line `line` ticked (or, with `on` false, unticked), when that line still reads `text` and its
// checkbox changes; else null. Nothing else in the text changes.
export function tickLine(body, line, text, on = true) {
  const rows = String(body ?? '').split('\n');
  const it = items(rows)[line - 1];
  if (it?.text !== text) return null;
  // A line with no checkbox (typed in the app, or written by hand in the tracker) gets one when it is met, so the tracker shows it.
  const row = rows[it.i], box = /^\s*[-*]\s*\[[ xX]\]/.test(row);
  const ticked = !on ? row.replace(/^(\s*[-*]\s*)\[[xX]\]/, '$1[ ]') : box ? row.replace(/^(\s*[-*]\s*)\[ \]/, '$1[x]') : row.replace(/^(\s*[-*]\s+)/, '$1[x] ');
  if (ticked === rows[it.i]) return null;
  rows[it.i] = ticked;
  return rows.join('\n');
}

// The text with Done-when line `line` (from 1) taken out, with its detail rows, when that line still reads `text`; else null.
export function withoutLine(body, line, text) {
  const rows = String(body ?? '').split('\n');
  const it = items(rows)[line - 1];
  if (it?.text !== text) return null;
  let end = it.i + 1;
  while (end < rows.length && /^\s+\S/.test(rows[end]) && !/^\s*[-*]\s/.test(rows[end])) end++;
  rows.splice(it.i, end - it.i);
  return rows.join('\n');
}

// The text with `<label>: <row>` written under Done-when line `line` (from 1), after its own rows and at their indent (six spaces
// when it has none), when that line still reads `text` and has no row of that label; else null. Nothing else in the text changes.
function withRow(body, line, text, label, row) {
  const rows = String(body ?? '').split('\n');
  const it = items(rows)[line - 1];
  if (!it || it.text !== text || it.rows.some(r => new RegExp(`^${label}:`, 'i').test(r))) return null;
  let end = it.i + 1;
  while (end < rows.length && /^\s+\S/.test(rows[end]) && !/^\s*[-*]\s/.test(rows[end]) && !/^\s*\d+[.)]\s/.test(rows[end])) end++;
  const indent = end > it.i + 1 ? rows[end - 1].match(/^\s*/)[0] : '      ';
  rows.splice(end, 0, `${indent}${label}: ${String(row).trim()}`);
  return rows.join('\n');
}
// An After row: `keys` (the keys of the lines it depends on) written as `After: a, b`.
export const withAfterRow = (body, line, text, keys) => withRow(body, line, text, 'After', [keys].flat().join(', '));
